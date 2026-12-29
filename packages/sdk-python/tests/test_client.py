"""Tests for the high-level Gladia client."""

from __future__ import annotations

import os
import subprocess
import sys

import pytest

from gladiaio_sdk.client import GladiaClient
from gladiaio_sdk.client_options import GladiaClientOptions, HttpRetryOptions, WebSocketRetryOptions
from gladiaio_sdk.version import SDK_VERSION


class FakeLiveV2AsyncClient:
  def __init__(self, options: GladiaClientOptions) -> None:  # pragma: no cover - simple carrier
    self.options = options


@pytest.fixture
def patched_async_live_v2_client(monkeypatch):
  created_clients: list[FakeLiveV2AsyncClient] = []

  def _factory(options: GladiaClientOptions) -> FakeLiveV2AsyncClient:
    client = FakeLiveV2AsyncClient(options)
    created_clients.append(client)
    return client

  monkeypatch.setattr("gladiaio_sdk.client.LiveV2AsyncClient", _factory)

  return created_clients


def test_client_repr_and_options_do_not_leak_api_key():
  secret = "super-secret-api-key"
  client = GladiaClient(
    api_key=secret,
    api_url="https://api.example.com",
    http_headers={"x-gladia-key": secret, "X-Custom": "1"},
  )
  assert client.options.api_key == secret
  assert secret not in repr(client)
  assert secret not in repr(client.options)
  assert "[REDACTED]" in repr(client.options)
  assert "X-Custom" in repr(client.options)


def test_async_live_v2_merges_inline_overrides(patched_async_live_v2_client):
  base_headers = {"x-gladia-version": "base", "Base-Header": "keep"}
  base_options = GladiaClientOptions(
    api_key="base-key",
    api_url="https://api.example.com",
    http_headers=base_headers.copy(),
    http_timeout=5,
    ws_timeout=7,
  )

  client = GladiaClient(base_options)

  merged_client = client.live_v2_async(
    api_key="override-key",
    http_headers={"x-gladia-version": "override", "X-Custom": "1"},
    http_timeout=-15,
    http_retry=HttpRetryOptions(max_attempts=3),
    ws_timeout=-25,
    ws_retry=WebSocketRetryOptions(max_attempts_per_connection=4),
  )

  assert isinstance(merged_client, FakeLiveV2AsyncClient)
  options = merged_client.options

  # Ensure we are not mutating the instance stored on GladiaClient
  assert options is not client.options
  assert client.options.api_key == "base-key"
  assert client.options.http_headers == base_headers

  # Overrides are honored and sanitized via __post_init__
  assert options.api_key == "override-key"
  assert options.api_url == "https://api.example.com"
  assert options.http_timeout == 0
  assert options.http_retry.max_attempts == 3
  assert options.ws_timeout == 0
  assert options.ws_retry.max_attempts_per_connection == 4

  expected_version = f"SdkPython/{SDK_VERSION}"
  assert options.http_headers["x-gladia-key"] == "override-key"
  assert options.http_headers["x-gladia-version"] == f"override {expected_version}"
  assert options.http_headers["X-Custom"] == "1"

  assert len(patched_async_live_v2_client) == 1


def test_async_live_v2_accepts_prebuilt_options(patched_async_live_v2_client):
  client = GladiaClient(
    api_key="base-key",
    api_url="https://api.example.com",
    http_headers={"x-gladia-version": "base"},
  )

  provided = GladiaClientOptions(
    api_key="provided-key",
    api_url="https://alt.example.net",
    http_headers={"x-gladia-version": "provided"},
    http_timeout=12,
    http_retry=HttpRetryOptions(max_attempts=6),
    ws_timeout=4,
    ws_retry=WebSocketRetryOptions(max_attempts_per_connection=8),
  )

  merged_client = client.live_v2_async(provided)

  assert isinstance(merged_client, FakeLiveV2AsyncClient)
  options = merged_client.options

  # The provided options should be used (without inheriting base client overrides)
  assert options.api_key == "provided-key"
  assert options.api_url == "https://alt.example.net"
  assert options.http_timeout == 12
  assert options.http_retry.max_attempts == 6
  assert options.ws_timeout == 4
  assert options.ws_retry.max_attempts_per_connection == 8

  expected_version = f"SdkPython/{SDK_VERSION}"
  assert options.http_headers["x-gladia-key"] == "provided-key"
  assert options.http_headers["x-gladia-version"] == f"provided {expected_version}"

  # The original GladiaClientOptions instance passed in remains untouched
  assert provided.api_key == "provided-key"
  assert provided.http_headers == {"x-gladia-version": "provided"}

  assert len(patched_async_live_v2_client) == 1


@pytest.mark.parametrize(
  ("env_url", "expected"),
  [(None, "https://eu.api.gladia.io"), ("https://api.gladia.io", "https://api.gladia.io")],
)
def test_default_api_url_is_gladia_connect(env_url: str | None, expected: str):
  # The default is read from the environment at import time, hence the fresh interpreter
  env = {k: v for k, v in os.environ.items() if k != "GLADIA_API_URL"}
  if env_url:
    env["GLADIA_API_URL"] = env_url
  code = (
    "from gladiaio_sdk import GladiaClient as C; c = C(api_key='key');"
    "print(c.prerecorded()._http_client._base_url, c.live()._http_client._base_url)"
  )
  out = subprocess.run(
    [sys.executable, "-c", code], env=env, capture_output=True, text=True, check=True
  )
  assert out.stdout.split() == [expected, expected]
