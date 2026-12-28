"""The live session's resume key, end to end against a gateway on localhost that follows the
contract (gladia-enterprise #9785)."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import NegotiationError

from gladiaio_sdk.client_options import GladiaClientOptions, WebSocketRetryOptions
from gladiaio_sdk.v2.live.async_client import LiveV2AsyncClient
from gladiaio_sdk.v2.live.client import LiveV2Client
from gladiaio_sdk.v2.live.types import LiveV2ConnectSessionOptions

ASK = "gladia-resume"

# The fake gateway logs the keys it sends: keep that out of what the tests capture
_gateway_logger = logging.getLogger("fake-gateway")
_gateway_logger.propagate = False


class FakeGateway:
  def __init__(self) -> None:
    # The subprotocol header of each handshake, and the URL it came to
    self.offers: list[str | None] = []
    self.urls: list[str] = []
    self.sockets: list[ServerConnection] = []
    self.keys: list[str] = []
    # False: a gateway that does not know the subprotocol, so does not echo it
    self.supported = True
    # False: the connection drops before its key was sent
    self.sends_key = True
    # A sync session connects from its constructor: wait for the test's listeners, or miss events
    self.listened_to = threading.Event()
    self.port = 0
    self._loop = asyncio.new_event_loop()
    self._started = threading.Event()
    self._thread = threading.Thread(target=self._run, daemon=True)
    self._thread.start()
    assert self._started.wait(5)

  def _run(self) -> None:
    asyncio.set_event_loop(self._loop)
    self._loop.run_until_complete(self._serve())

  async def _serve(self) -> None:
    self._stop = asyncio.Event()

    def select(_ws: Any, offered: Any) -> Any:
      return offered[0] if self.supported and offered else None

    async with serve(
      self._serve_client,
      "127.0.0.1",
      0,
      select_subprotocol=select,
      logger=_gateway_logger,
    ) as server:
      self.port = next(iter(server.sockets)).getsockname()[1]
      self._started.set()
      await self._stop.wait()

  async def _serve_client(self, ws: ServerConnection) -> None:
    assert ws.request
    offered = ws.request.headers.get("Sec-WebSocket-Protocol")
    self.offers.append(offered)
    self.urls.append(ws.request.path)
    self.sockets.append(ws)
    while not self.listened_to.is_set():
      await asyncio.sleep(0.001)
    if self.supported:
      if self.keys and offered != f"{ASK}.{self.keys[-1]}":
        await ws.close(4401, "Invalid resume key")
        return
      if offered and self.sends_key:
        key = f"s3cret-key_{len(self.keys) + 1}"
        self.keys.append(key)
        await ws.send(json.dumps({"type": "resume_key", "session_id": "s", "data": {"key": key}}))
    start = {"type": "start_recording", "session_id": "s", "created_at": "2026-12-28T09:00:00Z"}
    await ws.send(json.dumps(start))
    await ws.wait_closed()

  def drop(self) -> None:
    """The network drops: no closing handshake (1006)."""
    self._loop.call_soon_threadsafe(self.sockets[-1].transport.abort)

  def send(self, raw: str) -> None:
    asyncio.run_coroutine_threadsafe(self.sockets[-1].send(raw), self._loop).result(5)

  def stop(self) -> None:
    self._loop.call_soon_threadsafe(self._stop.set)
    self._thread.join(5)


class Session:
  """A live session, sync or async, with everything it handed to the user."""

  def __init__(self, gateway: FakeGateway, is_async: bool, **retry: Any) -> None:
    self.seen: list[tuple[str, Any]] = []
    self._gateway = gateway
    self._options = GladiaClientOptions(
      api_url=f"http://127.0.0.1:{gateway.port}",
      ws_retry=WebSocketRetryOptions(delay=lambda _: 0.005, **retry),
    )
    self._target = LiveV2ConnectSessionOptions(
      id="s", url=f"ws://127.0.0.1:{gateway.port}/v2/live?token=t"
    )
    self.session: Any = None
    self._loop: asyncio.AbstractEventLoop | None = None
    if is_async:
      self._loop = asyncio.new_event_loop()
      self._thread = threading.Thread(target=self._loop.run_forever, daemon=True)
      self._thread.start()
      asyncio.run_coroutine_threadsafe(self._open_async(), self._loop).result(5)
    else:
      self._listen(LiveV2Client(self._options).connect_session(self._target))

  async def _open_async(self) -> None:
    self._listen(LiveV2AsyncClient(self._options).connect_session(self._target))

  def _listen(self, session: Any) -> None:
    self.session = session
    for event in ("message", "error", "ended"):
      session.on(event, lambda payload, event=event: self.seen.append((event, payload)))
    self._gateway.listened_to.set()

  def payloads(self, event: str) -> list[Any]:
    return [payload for name, payload in list(self.seen) if name == event]

  def close(self) -> None:
    if not self._loop:
      self.session.end_session()
      return

    async def end() -> None:
      self.session.end_session()
      await asyncio.sleep(0.05)

    asyncio.run_coroutine_threadsafe(end(), self._loop).result(5)
    self._loop.call_soon_threadsafe(self._loop.stop)
    self._thread.join(5)


def wait_for(predicate: Callable[[], bool]) -> None:
  deadline = time.time() + 3
  while not predicate():
    assert time.time() < deadline, "timed out"
    time.sleep(0.005)


@pytest.fixture
def gateway() -> Iterator[FakeGateway]:
  fake = FakeGateway()
  yield fake
  fake.stop()


@pytest.fixture(params=[False, True], ids=["sync", "async"])
def connect(request: Any, gateway: FakeGateway) -> Iterator[Callable[..., Session]]:
  opened: list[Session] = []

  def _connect(**retry: Any) -> Session:
    opened.append(Session(gateway, request.param, **retry))
    return opened[-1]

  yield _connect
  for session in opened:
    session.close()


def ready(session: Session, connections: int) -> None:
  """``start_recording`` follows the key, so the key was read once it is seen."""
  wait_for(lambda: len(session.payloads("message")) == connections)


def assert_no_key_leak(session: Session, gateway: FakeGateway, log: str = "") -> None:
  ws = session.session._ws
  shown = "\n".join(
    [repr(session.seen), repr(session.session), str(session.session), repr(ws), *gateway.urls]
    + [f"{err!r} {err.__cause__!r} {err.__context__!r}" for err in session.payloads("error")]
  )
  assert "s3cret-key" not in shown + log
  assert "resume_key" not in shown


def test_reconnects_with_the_latest_key_and_never_shows_it(connect, gateway, caplog):
  caplog.set_level(logging.DEBUG, logger="websockets")
  session = connect()
  ready(session, 1)
  gateway.drop()
  ready(session, 2)
  gateway.drop()
  ready(session, 3)

  assert gateway.offers == [ASK, f"{ASK}.s3cret-key_1", f"{ASK}.s3cret-key_2"]
  assert [m.type for m in session.payloads("message")] == ["start_recording"] * 3
  assert session.payloads("error") == []
  assert_no_key_leak(session, gateway, caplog.text)
  # The rest of the debug log is still there, redacted
  assert "gladia-resume.[REDACTED]" in caplog.text
  assert "resume_key message [REDACTED]" in caplog.text
  assert "start_recording" in caplog.text


def test_asks_again_when_the_connection_dropped_before_a_key_arrived(connect, gateway):
  gateway.sends_key = False
  session = connect()
  ready(session, 1)
  gateway.sends_key = True
  gateway.drop()
  ready(session, 2)
  assert gateway.offers == [ASK, ASK]


def test_keeps_the_key_it_has_when_a_new_one_did_not_arrive(connect, gateway):
  session = connect()
  ready(session, 1)
  gateway.sends_key = False
  gateway.drop()
  ready(session, 2)
  gateway.drop()
  ready(session, 3)
  assert gateway.offers == [ASK, f"{ASK}.s3cret-key_1", f"{ASK}.s3cret-key_1"]


def test_does_not_retry_a_4401_even_when_close_codes_covers_it(connect, gateway):
  gateway.keys.append("someone-else")
  session = connect(close_codes=[(1002, 9999)])
  wait_for(lambda: bool(session.payloads("ended")))
  time.sleep(0.05)
  assert [(e.code, e.reason) for e in session.payloads("ended")] == [(4401, "Invalid resume key")]
  assert gateway.offers == [ASK]


def test_works_with_a_gateway_that_does_not_support_it(connect, gateway):
  gateway.supported = False
  session = connect(max_attempts_per_connection=1)
  ready(session, 1)
  gateway.drop()
  ready(session, 2)
  assert gateway.offers == [ASK, ASK]
  assert session.payloads("error") == []


def test_a_failed_handshake_does_not_show_the_key(connect, gateway, monkeypatch):
  session = connect(max_attempts_per_connection=1)
  ready(session, 1)

  # What `websockets` raises for a subprotocol it does not accept. Raised here rather than by a real
  # handshake: its sync client sometimes hangs after one the client refuses.
  def refused(*_args: Any, **_kwargs: Any) -> Any:
    raise NegotiationError(f"unsupported subprotocol: {ASK}.s3cret-key_1")

  monkeypatch.setattr("websockets.sync.client.connect", refused)
  monkeypatch.setattr("websockets.asyncio.client.connect", refused)
  gateway.drop()
  wait_for(lambda: bool(session.payloads("ended")))
  assert "gladia-resume.[REDACTED]" in str(session.payloads("error")[0])
  assert_no_key_leak(session, gateway)


@pytest.mark.parametrize(
  "raw",
  [
    '{"type": "resume_key", "data": {"key": "s3cret-key_cut"',
    '{"type": "resume_key"}',
    '{"type": "resume_key", "data": {"key": "s3cret-key bad"}}',
  ],
  ids=["cut", "no-data", "not-a-token"],
)
def test_ignores_a_malformed_resume_key_message_without_quoting_it(connect, gateway, raw):
  session = connect()
  ready(session, 1)
  gateway.send(raw)
  gateway.send('{"type": "ping"}')
  ready(session, 2)
  assert session.payloads("error") == []
  assert_no_key_leak(session, gateway)

  gateway.drop()
  ready(session, 3)
  assert gateway.offers[1] == f"{ASK}.s3cret-key_1"


def test_passes_on_other_messages_that_mention_resume_key(connect, gateway):
  session = connect()
  ready(session, 1)
  gateway.send('{"type": "some_new_type", "data": {"text": "say \\"resume_key\\""}}')
  ready(session, 2)
  assert session.payloads("message")[1].type == "some_new_type"
