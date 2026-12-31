from collections.abc import Iterable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit


def matches_status(status: int, rules: list[int | tuple[int, int]] | None) -> bool:
  if not rules:
    return False
  for rule in rules:
    if isinstance(rule, tuple):
      start, end = rule
      if start <= status <= end:
        return True
    else:
      if status == rule:
        return True
  return False


def _is_gladia_host(host: str) -> bool:
  return host == "gladia.io" or host.endswith(".gladia.io")


def assert_trusted_ws_url(url: str, base_url: str, trusted_hosts: Iterable[str] = ()) -> None:
  """Raise unless a live session may connect to ``url``: the audio and the session token go there.

  Accepted: the host of the API url (whatever the port), Gladia's hosts over TLS (a proxied API
  answers with Gladia's own WebSocket url) and ``trusted_hosts``. A session created over TLS never
  connects without it. The url holds the session token, so errors only quote its host.
  """
  target = urlsplit(url)
  base = urlsplit(base_url)
  if target.scheme not in ("ws", "wss"):
    raise ValueError(f"Refusing to open a live session over {target.scheme!r} (expected wss)")

  # A backslash or a control character may be read as another host by another url parser
  is_ambiguous = any(char == "\\" or char <= " " for char in url)
  host = target.hostname or ""
  base_host = base.hostname or ""
  is_trusted = (
    host == base_host
    or _is_gladia_host(host)
    or host in {trusted_host.lower() for trusted_host in trusted_hosts}
  )
  if is_ambiguous or not host or not is_trusted:
    raise ValueError(
      f"Refusing to open a live session on {host!r}: it is not the API host ({base_host!r}). "
      "If this host is yours, add it to the ws_trusted_hosts option."
    )
  if target.scheme == "ws" and (_is_gladia_host(host) or base.scheme in ("wss", "https")):
    raise ValueError(f"Refusing to open a live session on {host!r} without TLS (expected wss)")


def build_url(base_url: str, url: str) -> str:
  """Join ``base_url`` and ``url``, keeping any query string at the end.

  Absolute ``url`` values are returned unchanged. Path segments are concatenated
  (same as before) so proxy path prefixes are preserved, but base and relative
  query params are merged onto the final URL instead of being left mid-path.
  """
  if url.startswith(("ws://", "wss://", "http://", "https://")):
    return url

  base = urlsplit(base_url)
  rel = urlsplit(url)

  base_path = base.path
  rel_path = rel.path
  if base_path.endswith("/") and rel_path.startswith("/"):
    path = base_path + rel_path[1:]
  elif base_path.endswith("/") or rel_path.startswith("/"):
    path = base_path + rel_path
  elif base_path:
    path = f"{base_path}/{rel_path}"
  else:
    path = rel_path

  params = parse_qsl(base.query, keep_blank_values=True)
  params.extend(parse_qsl(rel.query, keep_blank_values=True))
  query = urlencode(params)

  return urlunsplit((base.scheme, base.netloc, path, query, rel.fragment or base.fragment))
