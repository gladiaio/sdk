"""Live sessions, sync and async, against a WebSocket server on localhost that misbehaves."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from websockets.sync.server import ServerConnection, serve

import gladiaio_sdk.network.websocket_client as ws_client_module
from gladiaio_sdk.client_options import GladiaClientOptions, WebSocketRetryOptions
from gladiaio_sdk.v2.live.async_client import LiveV2AsyncClient
from gladiaio_sdk.v2.live.client import LiveV2Client
from gladiaio_sdk.v2.live.generated_types import LiveV2InitResponse
from gladiaio_sdk.v2.live.types import LiveV2ConnectSessionOptions

START = json.dumps(
  {"type": "start_recording", "session_id": "s", "created_at": "2026-12-28T09:00:00Z"}
)


class Gateway:
  def __init__(self) -> None:
    self.connections = 0
    self.received: list[list[Any]] = []
    self.on_connection: Callable[[ServerConnection, int], None] = lambda _ws, _n: None
    self._server = serve(
      self._handle, "127.0.0.1", 0, select_subprotocol=lambda _ws, offered: offered[0]
    )
    self.port = self._server.socket.getsockname()[1]
    threading.Thread(target=self._server.serve_forever, daemon=True).start()

  def _handle(self, ws: ServerConnection) -> None:
    self.connections += 1
    received: list[Any] = []
    self.received.append(received)
    self.on_connection(ws, self.connections)
    for message in ws:
      received.append(message)

  def stop(self) -> None:
    self._server.shutdown()


@pytest.fixture
def gateway() -> Iterator[Gateway]:
  instance = Gateway()
  yield instance
  instance.stop()


Listeners = dict[str, Callable[..., Any]]


@pytest.fixture(params=["sync", "async"])
def run_session(request: pytest.FixtureRequest, gateway: Gateway):
  """Connect a session, call ``during`` on it, and return its ``ended`` event (None: never)."""

  def run(
    listeners: Listeners | None = None,
    during: Callable[[Any], None] = lambda _session: None,
    **retry: Any,
  ) -> Any:
    options = GladiaClientOptions(
      api_url=f"http://127.0.0.1:{gateway.port}",
      ws_retry=WebSocketRetryOptions(delay=lambda _: 0.001, **retry),
    )
    target = LiveV2ConnectSessionOptions(id="s", url=f"ws://127.0.0.1:{gateway.port}/v2/live")
    ended: list[Any] = []

    def listen(session: Any) -> None:
      session.on("ended", ended.append)
      for event, listener in (listeners or {}).items():
        session.on(event, listener)

    if request.param == "sync":
      session = LiveV2Client(options).connect_session(target)
      listen(session)
      during(session)
      session.join(3)
      session.end_session()
    else:

      async def run_async() -> None:
        async_session = LiveV2AsyncClient(options).connect_session(target)
        listen(async_session)
        during(async_session)
        deadline = time.monotonic() + 3
        while not ended and time.monotonic() < deadline:
          await asyncio.sleep(0.01)
        async_session.end_session()

      asyncio.run(run_async())
    return ended[0]

  return run


def test_stops_reconnecting_when_the_server_closes_every_connection(gateway, run_session):
  def close(ws: ServerConnection, _: int) -> None:
    # The sync session connects from its constructor: let the test add its listeners
    time.sleep(0.05 if gateway.connections == 1 else 0)
    ws.close(1011, "broken")

  gateway.on_connection = close
  ended = run_session()
  assert (ended.code, ended.reason) == (1011, "broken")
  assert gateway.connections == WebSocketRetryOptions().max_connections == 10


@pytest.mark.parametrize("max_connections", [0, 1])
def test_no_reconnection_with_max_connections(gateway, run_session, max_connections: int):
  def close(ws: ServerConnection, _: int) -> None:
    time.sleep(0.05)
    ws.close(1011)

  gateway.on_connection = close
  assert run_session(max_connections=max_connections).code == 1011
  assert gateway.connections == 1


def fail(*_: Any) -> None:
  raise RuntimeError("listener failure")


@pytest.mark.parametrize("listeners", [{}, {"message": fail}, {"message": fail, "error": fail}])
def test_goes_on_after_unhandled_errors(gateway, run_session, listeners: Listeners):
  def send(ws: ServerConnection, _: int) -> None:
    time.sleep(0.05)
    ws.send("not json")
    ws.send(START)
    ws.close(4500, "bye")

  gateway.on_connection = send
  assert run_session(listeners, max_connections=1).code == 4500


def test_the_exception_of_a_listener_is_an_error_event(gateway, run_session):
  def send(ws: ServerConnection, _: int) -> None:
    time.sleep(0.05)
    ws.send(START)
    ws.close(1000)

  gateway.on_connection = send
  errors: list[Exception] = []
  run_session({"message": fail, "error": errors.append})
  assert [str(error) for error in errors] == ["listener failure"]


def test_receives_messages_above_1_mib(gateway, run_session):
  messages: list[Any] = []

  def send(ws: ServerConnection, _: int) -> None:
    time.sleep(0.05)
    ws.send(json.dumps({"type": "new_type", "text": "a" * (2 * 1024 * 1024)}))
    ws.close(1000)

  gateway.on_connection = send
  assert run_session({"message": messages.append}).code == 1000
  assert len(messages[0].text) == 2 * 1024 * 1024


def test_an_oversized_message_ends_the_session(gateway, run_session, monkeypatch):
  monkeypatch.setattr(ws_client_module, "_MAX_MESSAGE_BYTES", 1024)

  def send(ws: ServerConnection, _: int) -> None:
    time.sleep(0.05)
    ws.send("a" * 2048)

  gateway.on_connection = send
  errors: list[Exception] = []
  assert run_session({"error": errors.append}).code == 1009
  assert [str(error) for error in errors] == ["Message larger than 1024 bytes received"]
  assert gateway.connections == 1


def test_sends_the_stop_again_when_reconnecting_after_it(gateway, run_session):
  def respond(ws: ServerConnection, count: int) -> None:
    stop = ws.recv(timeout=2)
    gateway.received[-1].append(stop)
    ws.close(1011 if count == 1 else 1000)

  gateway.on_connection = respond
  assert run_session(during=lambda session: session.stop_recording()).code == 1000
  stop_message = json.dumps({"type": "stop_recording"})
  assert [messages[0] for messages in gateway.received] == [stop_message, stop_message]


def test_end_session_while_the_session_is_created(gateway):
  """The sync session used to connect, and stream, after its end."""
  creating, created = threading.Event(), threading.Event()

  class SlowHttpClient:
    def post(self, _url: str, **_: Any) -> Any:
      creating.set()
      assert created.wait(5)
      session = LiveV2InitResponse(
        id="s", url=f"ws://127.0.0.1:{gateway.port}/v2/live", created_at=""
      )
      return type("Response", (), {"content": session.to_json().encode()})

  client = LiveV2Client(GladiaClientOptions(api_url=f"http://127.0.0.1:{gateway.port}"))
  client._http_client = SlowHttpClient()  # pyright: ignore[reportAttributeAccessIssue]
  session = client.start_session({"encoding": "wav/pcm"})
  assert creating.wait(5)

  session.end_session()
  created.set()
  assert session.join(5)
  session.send_audio(b"after the end")
  time.sleep(0.1)
  assert session.status == "ended"
  assert gateway.connections == 0
