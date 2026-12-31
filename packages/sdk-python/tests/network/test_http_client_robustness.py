"""Redirects, body timeouts and retries of the sync and async HTTP clients, on a local server."""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
import pytest

from gladiaio_sdk import GladiaClient
from gladiaio_sdk.client_options import HttpRetryOptions
from gladiaio_sdk.network import AsyncHttpClient, HttpClient, TimeoutError
from gladiaio_sdk.network.http_client import _check_redirect

JOB_ID = "00000000-0000-4000-8000-000000000000"

Respond = Callable[[BaseHTTPRequestHandler, int], None]


@dataclass
class Server:
  url: str = ""
  requests: list[tuple[str, dict[str, str], bytes]] = field(default_factory=list)


@pytest.fixture
def serve() -> Iterator[Callable[[Respond], Server]]:
  running: list[ThreadingHTTPServer] = []

  def start(respond: Respond) -> Server:
    server = Server()

    class Handler(BaseHTTPRequestHandler):
      def _handle(self) -> None:
        if "chunked" in self.headers.get("Transfer-Encoding", ""):
          body = b""
          while size := int(self.rfile.readline(), 16):
            body += self.rfile.read(size)
            self.rfile.readline()
          self.rfile.readline()
        else:
          body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        headers = {k.lower(): v for k, v in self.headers.items()}
        server.requests.append((self.path, headers, body))
        respond(self, len(server.requests))

      do_GET = do_POST = _handle

      def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    http_server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    http_server.daemon_threads = True
    server.url = f"http://127.0.0.1:{http_server.server_address[1]}"
    threading.Thread(target=http_server.serve_forever, args=(0.01,), daemon=True).start()
    running.append(http_server)
    return server

  yield start
  for http_server in running:
    http_server.shutdown()


def reply(handler: BaseHTTPRequestHandler, status: int, body: bytes = b"", **headers: str) -> None:
  handler.send_response(status)
  for name, value in {"content_length": str(len(body)), **headers}.items():
    handler.send_header(name.replace("_", "-"), value)
  handler.end_headers()
  handler.wfile.write(body)


@pytest.fixture(params=["sync", "async"])
def request_with(request: pytest.FixtureRequest) -> Callable[..., httpx.Response]:
  def send(server: Server, method: str = "get", timeout: float = 2, **kwargs: Any):
    options: dict[str, Any] = {
      "base_url": server.url,
      "headers": {"x-gladia-key": "secret", "x-proxy-token": "secret-too"},
      "query_params": {},
      "retry": HttpRetryOptions(max_attempts=3, delay=lambda _: 0),
      "timeout": timeout,
    }
    if request.param == "sync":
      client = HttpClient(**options)
      try:
        return getattr(client, method)("/path", kwargs)
      finally:
        client.close()

    async def run() -> httpx.Response:
      async_client = AsyncHttpClient(**options)
      try:
        return await getattr(async_client, method)("/path", kwargs)
      finally:
        await async_client.close()

    return asyncio.run(run())

  return send


@pytest.mark.parametrize("status", [307, 308])
def test_never_sends_a_body_to_another_origin(serve, request_with, status: int):
  sink = serve(lambda handler, _: reply(handler, 200))
  api = serve(lambda handler, _: reply(handler, status, location=sink.url))

  with pytest.raises(Exception, match="Refusing to send the body"):
    request_with(api, "post", body=b"audio")
  assert sink.requests == []
  assert len(api.requests) == 1  # not retried


def test_follows_a_307_on_the_same_origin_with_its_body(serve, request_with):
  def respond(handler: BaseHTTPRequestHandler, count: int) -> None:
    reply(handler, 307, location="/moved") if count == 1 else reply(handler, 200)

  api = serve(respond)
  request_with(api, "post", body=b"audio")
  assert [(path, body) for path, _, body in api.requests] == [
    ("/path", b"audio"),
    ("/moved", b"audio"),
  ]
  assert api.requests[1][1]["x-gladia-key"] == "secret"


def test_drops_custom_headers_on_another_origin(serve, request_with):
  sink = serve(lambda handler, _: reply(handler, 200, b"file"))
  api = serve(lambda handler, _: reply(handler, 302, location=sink.url))

  assert request_with(api).content == b"file"
  assert len(sink.requests) == 1
  assert "secret" not in str(sink.requests[0][1])


def test_refuses_a_redirect_from_https_to_http():
  response = httpx.Response(
    302,
    headers={"location": "http://api.gladia.io/file"},
    request=httpx.Request("GET", "https://api.gladia.io/file"),
  )
  with pytest.raises(Exception, match="it is not https"):
    _check_redirect(response)


def test_times_out_on_a_body_sent_drop_by_drop(serve, request_with):
  stop = threading.Event()

  def respond(handler: BaseHTTPRequestHandler, _: int) -> None:
    handler.send_response(200)
    handler.send_header("content-length", "1000")
    handler.end_headers()
    # Each read is well within the timeout
    while not stop.wait(0.05):
      try:
        handler.wfile.write(b" ")
      except OSError:
        return

  api = serve(respond)
  start = time.monotonic()
  try:
    with pytest.raises(TimeoutError):
      request_with(api, "post", timeout=0.3)
  finally:
    stop.set()
  assert time.monotonic() - start < 2
  assert len(api.requests) == 1


def test_a_success_with_a_truncated_body_is_not_sent_again(serve, request_with):
  api = serve(lambda handler, _: reply(handler, 201, b'{"id":', content_length="100"))
  with pytest.raises(Exception, match="not sent again"):
    request_with(api, "post")
  assert len(api.requests) == 1


@pytest.mark.parametrize(
  ("retry_after", "timeout", "expected"),
  [
    (lambda: "1", 5, (0.95, 3)),
    # HTTP dates have no fraction of a second: 1 to 2 seconds
    (
      lambda: format_datetime(datetime.now(timezone.utc) + timedelta(seconds=2), usegmt=True),
      5,
      (0.9, 4),
    ),
    # Capped by the timeout
    (lambda: "3600", 0.3, (0.28, 2)),
    (lambda: "soon", 5, (0, 0.9)),
  ],
)
def test_honours_retry_after(serve, request_with, retry_after, timeout, expected):
  def respond(handler: BaseHTTPRequestHandler, count: int) -> None:
    reply(handler, 429, retry_after=retry_after()) if count == 1 else reply(handler, 200)

  api = serve(respond)
  start = time.monotonic()
  request_with(api, timeout=timeout)
  assert expected[0] <= time.monotonic() - start < expected[1]
  assert len(api.requests) == 2


@pytest.mark.parametrize("is_async", [False, True])
def test_idempotency_key_is_the_same_on_every_retry(serve, is_async: bool):
  def respond(handler: BaseHTTPRequestHandler, count: int) -> None:
    if count in (1, 2):
      reply(handler, 503)
    else:
      reply(handler, 201, f'{{"id": "{JOB_ID}", "result_url": ""}}'.encode())

  api = serve(respond)
  gladia = GladiaClient(
    api_key="key",
    api_url=api.url,
    http_retry=HttpRetryOptions(max_attempts=3, delay=lambda _: 0),
  )
  body = {"audio_url": "https://example.com/a.wav"}
  if is_async:

    async def run() -> None:
      client = gladia.prerecorded_async()
      await client.create(body)
      await client.create(body)

    asyncio.run(run())
  else:
    client = gladia.prerecorded()
    client.create(body)
    client.create(body)

  keys = [headers["idempotency-key"] for _, headers, _ in api.requests]
  assert len(keys) == 4
  assert len(set(keys[:3])) == 1
  assert keys[3] != keys[0]


def test_transcribe_warns_for_a_str_path_only(monkeypatch, recwarn):
  client = GladiaClient(api_key="key").prerecorded()
  uploaded = type("Uploaded", (), {"audio_url": "https://api.gladia.io/file/1"})
  monkeypatch.setattr(client, "upload_file", lambda _: uploaded)
  monkeypatch.setattr(client, "create_and_poll", lambda *_, **__: None)

  def deprecations() -> list[Any]:
    return [w for w in recwarn if issubclass(w.category, DeprecationWarning)]

  client.transcribe("https://example.com/a.wav")
  client.transcribe(Path("audio.wav"))
  assert deprecations() == []

  client.transcribe("audio.wav")
  assert len(deprecations()) == 1
  assert deprecations()[0].filename == __file__
