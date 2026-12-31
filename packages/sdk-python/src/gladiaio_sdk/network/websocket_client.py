"""Async WebSocket client/session with retry and timeout semantics matching the JS SDK."""

import asyncio
import logging
import threading
from abc import ABC, abstractmethod
from collections.abc import Callable, Iterable
from contextlib import suppress
from enum import Enum
from typing import Any, final

from typing_extensions import override
from websockets import ConnectionClosed
from websockets.asyncio import client as async_ws_client
from websockets.frames import CloseCode
from websockets.sync import client as sync_ws_client

from gladiaio_sdk.client_options import WebSocketRetryOptions
from gladiaio_sdk.network.helper import assert_trusted_ws_url, build_url, matches_status
from gladiaio_sdk.network.resume_key import (
  WS_CLOSE_UNAUTHORIZED,
  ResumeKeyHolder,
  redact,
  ws_logger,
)

_logger = logging.getLogger("gladiaio_sdk")

# The `websockets` default (1 MiB) is too small for the final results of a long session
_MAX_MESSAGE_BYTES = 16 * 1024 * 1024


class WS_STATES(Enum):
  CONNECTING = 0
  OPEN = 1
  CLOSING = 2
  CLOSED = 3


class AbstractWebSocketSession(ABC):
  onconnecting: Callable[[dict[str, int]], None] | None = None
  onopen: Callable[[dict[str, int]], None] | None = None
  onerror: Callable[[Exception], None] | None = None
  onclose: Callable[[dict[str, object]], None] | None = None
  onmessage: Callable[[dict[str, object]], None] | None = None

  _ready_state: WS_STATES = WS_STATES.CONNECTING
  _url: str
  _retry: WebSocketRetryOptions
  _timeout: float
  _connection_count: int
  _connection_attempt: int

  def __init__(
    self, url: str, retry: WebSocketRetryOptions, timeout: float, resume_key: bool = False
  ) -> None:
    self._url = url
    self._retry = retry
    self._timeout = timeout
    self._resume_key = ResumeKeyHolder() if resume_key else None
    self._ready_state = WS_STATES.CONNECTING
    self._connection_count = 0
    self._connection_attempt = 0

  @property
  def ready_state(self) -> WS_STATES:
    return self._ready_state

  @property
  def url(self) -> str:
    return self._url

  @abstractmethod
  def close(self, code: int = CloseCode.NORMAL_CLOSURE, reason: str = "") -> None: ...

  def _connect_options(self) -> dict[str, Any]:
    options: dict[str, Any] = {
      "open_timeout": self._timeout if self._timeout > 0 else None,
      "max_size": _MAX_MESSAGE_BYTES,
    }
    if self._resume_key:
      options["subprotocols"] = [self._resume_key.subprotocol()]
      options["logger"] = ws_logger
    return options

  def _emit_message(self, msg: str | bytes) -> None:
    if self._resume_key and self._resume_key.capture(msg):
      return
    if self.onmessage:
      try:
        self.onmessage({"data": msg})
      except Exception as err:
        # A failing handler must not stop the reader: the session would stall without ending
        self._report_error(err)

  def _report_error(self, err: Exception) -> None:
    try:
      if self.onerror:
        self.onerror(err)
        return
    except Exception as handler_err:
      err = handler_err
    _logger.error("Unhandled error in a live session", exc_info=err)

  def _reconnect_delay(self) -> float:
    """The first reconnection is immediate, so that a dropped connection resumes at once; the next
    ones wait, as the server may close every one of them."""
    return self._retry.delay(self._connection_count - 1) if self._connection_count > 1 else 0

  def _begin_connect(self, is_retry: bool) -> None:
    if not is_retry:
      self._connection_count += 1
      self._connection_attempt = 0
    self._connection_attempt += 1
    self._ready_state = WS_STATES.CONNECTING
    if self.onconnecting:
      self.onconnecting(
        {
          "connection": self._connection_count,
          "attempt": self._connection_attempt,
        }
      )

  def _emit_open(self) -> None:
    self._ready_state = WS_STATES.OPEN
    if self.onopen:
      self.onopen(
        {
          "connection": self._connection_count,
          "attempt": self._connection_attempt,
        }
      )

  def _is_max_connections_reached(self) -> bool:
    return self._connection_count >= self._retry.max_connections

  def _is_close_retryable(self, close_code: int) -> bool:
    return close_code != WS_CLOSE_UNAUTHORIZED and matches_status(
      close_code, self._retry.close_codes
    )

  @staticmethod
  def _is_oversized_message(ws: Any) -> bool:
    """Whether the client closed the connection on a message above ``_MAX_MESSAGE_BYTES``."""
    protocol = getattr(ws, "protocol", None)
    sent = getattr(protocol, "close_sent", None)
    return (
      sent is not None
      and sent.code == CloseCode.MESSAGE_TOO_BIG
      and not getattr(protocol, "close_rcvd_then_sent", False)
    )

  def _close_on_oversized_message(self) -> None:
    # Not retried: the server would send the same message again
    reason = f"Message larger than {_MAX_MESSAGE_BYTES} bytes received"
    self._report_error(Exception(reason))
    self.close(CloseCode.MESSAGE_TOO_BIG, reason)

  def _handle_error(self, err: Exception | None) -> bool:
    if self._ready_state != WS_STATES.CONNECTING:
      return False
    no_retry = (
      isinstance(err, (asyncio.TimeoutError, TimeoutError))
      or self._connection_attempt >= self._retry.max_attempts_per_connection
    )
    if no_retry:
      if self.onerror:
        self.onerror(Exception("WebSocket connection error" if err is None else redact(str(err))))
      close_code = CloseCode.ABNORMAL_CLOSURE
      close_reason = "WebSocket connection error"
      if isinstance(err, (asyncio.TimeoutError, TimeoutError)):
        close_code = 3008
        close_reason = "WebSocket connection timeout"
      self.close(close_code, close_reason)
      return False

    return True

  def _on_ws_close(self, code: int = CloseCode.NORMAL_CLOSURE, reason: str = "") -> None:
    if self._ready_state != WS_STATES.CLOSED:
      self._ready_state = WS_STATES.CLOSED
      if self.onclose:
        self.onclose({"code": code, "reason": reason})

    if self._resume_key:
      self._resume_key.clear()

    # Drop handlers to avoid leaks
    self.onconnecting = None
    self.onopen = None
    self.onclose = None
    self.onerror = None
    self.onmessage = None

    # Best-effort: clear ws reference if present on subclass
    with suppress(Exception):
      if hasattr(self, "_ws"):
        self._ws = None


@final
class AsyncWebSocketSession(AbstractWebSocketSession):
  _ws: async_ws_client.ClientConnection | None = None
  _connection_timeout_handle: asyncio.TimerHandle | None = None
  _task: asyncio.Task[None]

  def __init__(
    self, url: str, retry: WebSocketRetryOptions, timeout: float, resume_key: bool = False
  ) -> None:
    super().__init__(url, retry, timeout, resume_key)
    # Create task on the current event loop; if none is running, this schedules
    # the coroutine for when the loop starts (avoids RuntimeError in sync contexts/tests).
    loop = asyncio.get_event_loop()
    self._task = loop.create_task(self._connect())

  def send(self, data: str | bytes) -> None:
    if self.ready_state == WS_STATES.OPEN:
      if not self._ws:
        raise RuntimeError("readyState is open but ws is not initialized")
      _ = asyncio.create_task(self._ws.send(data))
    else:
      raise RuntimeError("WebSocket is not open")

  @override
  def close(self, code: int = CloseCode.NORMAL_CLOSURE, reason: str = "") -> None:
    if self.ready_state in (WS_STATES.CLOSING, WS_STATES.CLOSED):
      return

    self._ready_state = WS_STATES.CLOSING

    if self._ws and self._ws.state == 1:
      _ = asyncio.create_task(self._ws.close(code=code))
    else:
      self._on_ws_close(code, reason)

  async def _connect(self, is_retry: bool = False) -> None:
    self._begin_connect(is_retry)

    async def on_error(err: Exception | None) -> None:
      if not self._handle_error(err):
        return
      await asyncio.sleep(self._retry.delay(self._connection_attempt))
      if self._ready_state == WS_STATES.CONNECTING:
        await self._connect(True)

    try:
      ws = await async_ws_client.connect(self._url, **self._connect_options())
    except Exception as e:
      await on_error(e)
      return

    if self._ready_state != WS_STATES.CONNECTING:
      await ws.close(code=CloseCode.GOING_AWAY)
      return

    self._ws = ws
    self._emit_open()

    async def reader() -> None:
      with suppress(Exception):
        while True:
          msg = await ws.recv()
          self._emit_message(msg)

    reader_task = asyncio.create_task(reader())

    error: Exception | None = None
    try:
      await ws.wait_closed()
    except Exception as e:
      error = e
    finally:
      _ = reader_task.cancel()
      with suppress(asyncio.CancelledError):
        await reader_task

    if self._ws is not ws:
      return

    self._ws = None

    close_code = ws.close_code
    close_reason = ws.close_reason or ""
    if close_code is None:
      if error is None:
        close_code = CloseCode.NORMAL_CLOSURE
      else:
        close_code = CloseCode.ABNORMAL_CLOSURE
        close_reason = "WebSocket connection error"

    if self.ready_state == WS_STATES.CLOSING:
      self._on_ws_close(close_code, close_reason)
      return

    if self._is_oversized_message(ws):
      self._close_on_oversized_message()
      return

    if self._is_max_connections_reached() or not self._is_close_retryable(close_code):
      self.close(
        close_code,
        close_reason,
      )
      return

    self._ready_state = WS_STATES.CONNECTING
    await asyncio.sleep(self._reconnect_delay())
    if self._ready_state == WS_STATES.CONNECTING:
      self._task = asyncio.create_task(self._connect(False))


@final
class WebSocketSession(AbstractWebSocketSession):
  _ws: sync_ws_client.ClientConnection | None = None
  _thread: threading.Thread | None = None
  _stop: threading.Event
  _send_lock: threading.Lock

  def __init__(
    self, url: str, retry: WebSocketRetryOptions, timeout: float, resume_key: bool = False
  ) -> None:
    super().__init__(url, retry, timeout, resume_key)
    self._stop = threading.Event()
    self._send_lock = threading.Lock()

  def send(self, data: str | bytes) -> None:
    if self.ready_state == WS_STATES.OPEN:
      if not self._ws:
        raise RuntimeError("readyState is open but ws is not initialized")
      with self._send_lock:
        self._ws.send(data)
    else:
      raise RuntimeError("WebSocket is not open")

  @override
  def close(self, code: int = CloseCode.NORMAL_CLOSURE, reason: str = "") -> None:
    if self.ready_state in (WS_STATES.CLOSING, WS_STATES.CLOSED):
      return

    self._ready_state = WS_STATES.CLOSING
    self._stop.set()

    if self._ws and self._ws.state == 1:
      self._ws.close(code=code)
    else:
      self._on_ws_close(code, reason)

  def start(self) -> None:
    """Start the background receive/reconnect loop in a dedicated thread."""
    if self._thread and self._thread.is_alive():
      return
    t = threading.Thread(target=self._connect, name="ws-recv", daemon=True)
    self._thread = t
    t.start()

  def _connect(self, is_retry: bool = False) -> None:
    if self._stop.is_set():
      return
    self._begin_connect(is_retry)

    def on_error(err: Exception | None) -> None:
      if not self._handle_error(err):
        return
      _ = self._stop.wait(self._retry.delay(self._connection_attempt))
      if self._ready_state == WS_STATES.CONNECTING:
        self._connect(True)

    try:
      ws = sync_ws_client.connect(self._url, **self._connect_options())
    except Exception as e:
      on_error(e)
      return

    if self._ready_state != WS_STATES.CONNECTING or self._stop.is_set():
      ws.close(code=CloseCode.GOING_AWAY)
      return

    self._ws = ws
    self._emit_open()

    close_code: int = CloseCode.ABNORMAL_CLOSURE
    close_reason: str = "Abnormal closure"
    try:
      while not self._stop.is_set():
        msg = ws.recv()
        self._emit_message(msg)
    except ConnectionClosed as e:
      if e.rcvd:
        close_code = e.rcvd.code
        close_reason = e.rcvd.reason
    except Exception as e:
      # Whatever happens, the session must go on or end, never stay open without a reader
      self._report_error(e)
      with suppress(Exception):
        ws.close(code=CloseCode.INTERNAL_ERROR)

    if self._ws is not ws:
      return

    self._ws = None

    if self.ready_state == WS_STATES.CLOSING:
      self._on_ws_close(close_code, close_reason)
      return

    if self._is_oversized_message(ws):
      self._close_on_oversized_message()
      return

    if self._is_max_connections_reached() or not self._is_close_retryable(close_code):
      self.close(
        close_code,
        close_reason,
      )
      return

    self._ready_state = WS_STATES.CONNECTING
    if not self._stop.wait(self._reconnect_delay()):
      self._connect(False)


@final
class WebSocketClient:
  def __init__(
    self,
    base_url: str,
    retry: WebSocketRetryOptions,
    timeout: float,
    resume_key: bool = False,
    trusted_hosts: Iterable[str] = (),
  ) -> None:
    self._base_url = base_url
    # Hosts a session may connect to, besides the one of base_url and Gladia's
    self._trusted_hosts = tuple(trusted_hosts)
    self._retry = retry
    self._timeout = timeout
    # Ask the server for a resume key and reconnect with it (see resume_key.py)
    self._resume_key = resume_key

  def _build_session_url(self, url: str) -> str:
    """Raises if ``url`` is not on the API host: the session would send the audio elsewhere."""
    session_url = build_url(self._base_url, url)
    assert_trusted_ws_url(session_url, self._base_url, self._trusted_hosts)
    return session_url

  def create_session(self, url: str) -> WebSocketSession:
    return WebSocketSession(
      self._build_session_url(url), self._retry, self._timeout, self._resume_key
    )

  def create_async_session(self, url: str) -> AsyncWebSocketSession:
    return AsyncWebSocketSession(
      self._build_session_url(url), self._retry, self._timeout, self._resume_key
    )
