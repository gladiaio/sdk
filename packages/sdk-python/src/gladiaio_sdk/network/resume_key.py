"""The resume key of a live session: a secret the gateway gives each connection, so that the
session's URL alone no longer lets someone else take the session over.

- the first connection offers the bare ``gladia-resume`` WebSocket subprotocol;
- the gateway answers with a ``resume_key`` message, a new key on every connection;
- a reconnect offers ``gladia-resume.<key>``, with the latest key received.

A server that does not know the subprotocol ignores it. The key stays in memory, here only:
``resume_key`` messages are never passed on, and the logs of ``websockets`` are redacted."""

from __future__ import annotations

import json
import logging
import re
from typing import Any, final

from typing_extensions import override
from websockets.typing import Subprotocol

_RESUME_SUBPROTOCOL = "gladia-resume"
_RESUME_KEY_MESSAGE = "resume_key"
_REDACTED = "[REDACTED]"

# What a subprotocol may contain (an RFC 7230 token)
_TOKEN = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+")
_KEYED_SUBPROTOCOL = re.compile(re.escape(_RESUME_SUBPROTOCOL) + r"\.[^\s,]+")

# How the gateway closes a connection it refuses, among others for a missing or wrong key
WS_CLOSE_UNAUTHORIZED = 4401


@final
class ResumeKeyHolder:
  __slots__ = ("_key",)

  def __init__(self) -> None:
    self._key: str | None = None

  def subprotocol(self) -> Subprotocol:
    """The subprotocol to offer on the next connection."""
    if self._key is None:
      return Subprotocol(_RESUME_SUBPROTOCOL)
    return Subprotocol(f"{_RESUME_SUBPROTOCOL}.{self._key}")

  def clear(self) -> None:
    self._key = None

  def capture(self, raw: str | bytes) -> bool:
    """Keep the key of a ``resume_key`` message.

    Returns whether ``raw`` is such a message, which must then go no further."""
    text = raw if isinstance(raw, str) else raw.decode("utf-8", errors="replace")
    # Cheap check first: every message goes through here
    if _RESUME_KEY_MESSAGE not in text:
      return False
    try:
      message = json.loads(text)
    except ValueError:
      # Malformed: reporting it would quote its content, so the key with it
      return f'"{_RESUME_KEY_MESSAGE}"' in text
    if not isinstance(message, dict) or message.get("type") != _RESUME_KEY_MESSAGE:
      return False

    data = message.get("data")
    key = data.get("key") if isinstance(data, dict) else None
    # An unusable key is ignored: the previous one still opens the session
    if isinstance(key, str) and _TOKEN.fullmatch(key):
      self._key = key
    return True


def redact(text: str) -> str:
  """``text`` without the key of a ``gladia-resume.<key>`` subprotocol."""
  return _KEYED_SUBPROTOCOL.sub(f"{_RESUME_SUBPROTOCOL}.{_REDACTED}", text)


def _redact_log_arg(arg: Any) -> Any:
  # A WebSocket frame: its string form is cut in the middle, so look at its payload
  payload = getattr(arg, "data", None)
  if isinstance(payload, (bytes, bytearray, memoryview)) and _RESUME_KEY_MESSAGE.encode() in bytes(
    payload
  ):
    return f"{_RESUME_KEY_MESSAGE} message {_REDACTED}"
  if isinstance(arg, str):
    return redact(arg)
  return arg


@final
class _RedactingLogger(logging.LoggerAdapter):  # pyright: ignore[reportMissingTypeArgument]
  @override
  def log(self, level: int, msg: object, *args: object, **kwargs: Any) -> None:
    if self.isEnabledFor(level):
      self.logger.log(level, msg, *(_redact_log_arg(arg) for arg in args), **kwargs)


# At DEBUG level, `websockets` logs the handshake headers and every frame, the key among them
ws_logger = _RedactingLogger(logging.getLogger("websockets.client"), {})
