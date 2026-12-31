import pytest

from gladiaio_sdk.client_options import WebSocketRetryOptions
from gladiaio_sdk.network import WebSocketClient
from gladiaio_sdk.network.helper import assert_trusted_ws_url


@pytest.mark.parametrize(
  ("url", "base_url"),
  [
    ("wss://api.gladia.io/v2/live?token=t", "wss://api.gladia.io"),
    ("wss://eu.api.gladia.io/v2/live?token=t", "wss://api.gladia.io"),
    # A proxied API answers with Gladia's url
    ("wss://api.gladia.io/v2/live?token=t", "ws://localhost:3000/gladia"),
    # Same host, whatever the port
    ("ws://localhost:9000/v2/live", "ws://localhost:8080"),
    ("wss://gladia.example.com/v2/live", "wss://GLADIA.example.com"),
  ],
)
def test_accepts(url: str, base_url: str):
  assert_trusted_ws_url(url, base_url)


@pytest.mark.parametrize(
  ("url", "base_url"),
  [
    ("wss://attacker.example/capture", "wss://api.gladia.io"),
    ("wss://api.gladia.io.attacker.example/", "wss://api.gladia.io"),
    ("wss://evilgladia.io/", "wss://api.gladia.io"),
    ("wss://api.gladia.io@attacker.example/", "wss://api.gladia.io"),
    ("wss://attacker.example\\@api.gladia.io/", "wss://api.gladia.io"),
    ("ws://169.254.169.254/latest", "ws://localhost:8080"),
    ("https://api.gladia.io/", "wss://api.gladia.io"),
    # No TLS
    ("ws://api.gladia.io/v2/live", "wss://api.gladia.io"),
    ("ws://api.gladia.io/v2/live", "ws://localhost:3000"),
    ("ws://gladia.example.com/v2/live", "wss://gladia.example.com"),
  ],
)
def test_refuses(url: str, base_url: str):
  with pytest.raises(ValueError, match="Refusing to open a live session"):
    assert_trusted_ws_url(url, base_url)


def test_trusted_hosts_and_no_token_in_the_error():
  url = "wss://ws.example.com/?token=secret"
  assert_trusted_ws_url(url, "wss://api.example.com", ["WS.example.com"])
  client = WebSocketClient("wss://api.example.com", WebSocketRetryOptions(), 1)
  with pytest.raises(ValueError, match="ws_trusted_hosts") as err:
    client.create_session(url)
  assert "secret" not in str(err.value)
