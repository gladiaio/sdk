import os
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Literal, cast

# Region parameter
Region = Literal["eu-west", "us-west"]

# Default HTTP query parameters attached to every request from an HTTP client.
QueryParams = dict[str, str]

# Default timeouts (seconds) for general HTTP / WebSocket clients.
DEFAULT_HTTP_TIMEOUT: float = 10
DEFAULT_WS_TIMEOUT: float = 10


@dataclass(frozen=True, slots=True)
class PreRecordedV2Timeouts:
  """HTTP and flow timeouts for pre-recorded V2 (seconds).

  ``poll``, ``create_and_poll``, and ``transcribe`` accept ``timeout=None`` to wait
  indefinitely. When those parameters are omitted, these values apply.
  """

  transcribe: float = 7200
  poll: float = 7200
  create_and_poll: float = 7200

  upload_file: float = 300
  get_file: float = 300

  create: float = 60
  delete: float = 60

  get: float = 10
  list: float = 10

  def __post_init__(self) -> None:
    for name in (
      "transcribe",
      "create",
      "upload_file",
      "get",
      "delete",
      "list",
      "poll",
      "create_and_poll",
      "get_file",
    ):
      v = max(0, float(getattr(self, name)))
      object.__setattr__(self, name, v)


@dataclass(frozen=True, slots=True)
class LiveV2Timeouts:
  """HTTP timeouts for live V2 job-management operations (seconds)."""

  get: float = 10
  delete: float = 60
  get_file: float = 300
  list: float = 10

  def __post_init__(self) -> None:
    for name in ("get", "delete", "get_file", "list"):
      v = max(0, float(getattr(self, name)))
      object.__setattr__(self, name, v)


@dataclass(frozen=True, slots=True)
class HttpRetryOptions:
  """Retry behavior for HTTP requests. Retries are not triggered after a timeout."""

  max_attempts: int = 2
  """Maximum number of attempts for a request. 0 or 1 for no retry."""
  status_codes: list[int | tuple[int, int]] = field(
    default_factory=lambda: [408, 413, (500, 599), 429]
  )
  """Delay in seconds between attempts. Callable(attempt_number) -> seconds."""
  delay: Callable[[int], float] = lambda attempt: min(0.3 * (2.0 ** (attempt - 1)), 10)

  def __post_init__(self) -> None:
    object.__setattr__(self, "max_attempts", max(1, self.max_attempts))


@dataclass(frozen=True, slots=True)
class WebSocketRetryOptions:
  """Retry behavior for WebSocket connections. Attempt count resets after a successful connection. Retries are not triggered after a timeout."""

  max_attempts_per_connection: int = 5
  """Maximum number of attempts for a connection. 0 or 1 for no retry."""
  """Delay in seconds between reconnection attempts. Callable(attempt_number) -> seconds."""
  delay: Callable[[int], float] = lambda attempt: min(0.3 * (2.0 ** (attempt - 1)), 2)
  max_connections: int = 10
  """Maximum number of connections over a whole live session, the first one included. 0 or 1 for no reconnection."""
  close_codes: list[int | tuple[int, int]] = field(
    default_factory=lambda: [(1002, 4399), (4500, 9999)]
  )

  def __post_init__(self) -> None:
    object.__setattr__(
      self, "max_attempts_per_connection", max(1, self.max_attempts_per_connection)
    )
    object.__setattr__(self, "max_connections", max(1, self.max_connections))


@dataclass(frozen=True, slots=True)
class GladiaClientOptions:
  """Top-level client options. Timeouts are in seconds (unlike the JS SDK, which uses milliseconds).

  Pre-recorded V2 uses :class:`PreRecordedV2Timeouts` for per-operation HTTP limits and
  default poll/transcribe deadlines; see ``prerecorded_timeouts``.
  """

  # repr=False so accidental logging / repr(client.options) does not leak the key.
  api_key: str | None = field(default=os.environ.get("GLADIA_API_KEY"), repr=False)
  api_url: str = os.environ.get("GLADIA_API_URL", "https://api.gladia.io")
  # Only applied to live session creation (POST /v2/live). Other routes ignore it.
  region: Region | None = cast(Region | None, os.environ.get("GLADIA_REGION"))
  http_headers: dict[str, str] = field(default_factory=dict)
  http_retry: HttpRetryOptions = HttpRetryOptions()
  """HTTP request timeout in seconds. Default 10. Retries are not triggered after a timeout."""
  http_timeout: float = DEFAULT_HTTP_TIMEOUT
  prerecorded_timeouts: PreRecordedV2Timeouts = field(default_factory=PreRecordedV2Timeouts)
  live_timeouts: LiveV2Timeouts = field(default_factory=LiveV2Timeouts)
  ws_retry: WebSocketRetryOptions = WebSocketRetryOptions()
  """WebSocket connection timeout in seconds. Default 10. Retries are not triggered after a timeout."""
  ws_timeout: float = DEFAULT_WS_TIMEOUT
  # Hosts a live session may connect to, besides the one of api_url and Gladia's own hosts. Only
  # needed when your deployment serves its WebSockets from another host than its API.
  ws_trusted_hosts: tuple[str, ...] = ()

  def __post_init__(self) -> None:
    object.__setattr__(self, "http_timeout", max(0, self.http_timeout))
    object.__setattr__(self, "ws_timeout", max(0, self.ws_timeout))

  def __repr__(self) -> str:
    # api_key is omitted (repr=False); also redact credential headers if present.
    sensitive = {"x-gladia-key", "authorization", "cookie"}
    safe_headers = {
      k: ("[REDACTED]" if k.lower() in sensitive else v) for k, v in self.http_headers.items()
    }
    return (
      f"{self.__class__.__name__}("
      f"api_url={self.api_url!r}, "
      f"region={self.region!r}, "
      f"http_headers={safe_headers!r}, "
      f"http_retry={self.http_retry!r}, "
      f"http_timeout={self.http_timeout!r}, "
      f"prerecorded_timeouts={self.prerecorded_timeouts!r}, "
      f"live_timeouts={self.live_timeouts!r}, "
      f"ws_retry={self.ws_retry!r}, "
      f"ws_timeout={self.ws_timeout!r}, "
      f"ws_trusted_hosts={self.ws_trusted_hosts!r})"
    )
