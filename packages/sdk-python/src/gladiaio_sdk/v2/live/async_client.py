from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any, final
from urllib.parse import urlparse

from gladiaio_sdk.client_options import GladiaClientOptions, QueryParams
from gladiaio_sdk.network import AsyncHttpClient, WebSocketClient
from gladiaio_sdk.v2.core import V2JobCore
from gladiaio_sdk.v2.live.async_session import LiveV2AsyncSession
from gladiaio_sdk.v2.live.types import LiveV2ConnectSessionOptions

if TYPE_CHECKING:
  from gladiaio_sdk.v2.live.generated_types import (
    LiveV2InitRequest,
    LiveV2ListParams,
    LiveV2ListResponse,
    LiveV2Response,
  )


@final
class LiveV2AsyncClient:
  def __init__(self, options: GladiaClientOptions) -> None:
    base_http_url = urlparse(options.api_url)
    base_http_url = base_http_url._replace(scheme=re.sub(r"^ws", "http", base_http_url.scheme))

    query_params: QueryParams = {}

    self._http_client = AsyncHttpClient(
      base_url=base_http_url.geturl(),
      headers=options.http_headers,
      query_params=query_params,
      retry=options.http_retry,
      timeout=options.http_timeout,
    )

    base_ws_url = urlparse(options.api_url)
    base_ws_url = base_ws_url._replace(scheme=re.sub(r"^http", "ws", base_ws_url.scheme))
    self._ws_client = WebSocketClient(
      base_url=base_ws_url.geturl(),
      retry=options.ws_retry,
      timeout=options.ws_timeout,
      resume_key=True,
      trusted_hosts=options.ws_trusted_hosts,
    )

    self._options = options
    self._core = V2JobCore(base_path="/v2/live", kind="Live")

  def start_session(self, options: LiveV2InitRequest | dict[str, Any]) -> LiveV2AsyncSession:
    """Start a new live session.

    Args:
      options: The session options as a ``LiveV2InitRequest`` instance or a plain dict. A dict is
        sent as-is, so it can hold options the SDK doesn't type yet.
    """
    return LiveV2AsyncSession(
      options=options,
      http_client=self._http_client,
      ws_client=self._ws_client,
      region=self._options.region,
      api_url=self._options.api_url,
    )

  def connect_session(self, options: LiveV2ConnectSessionOptions) -> LiveV2AsyncSession:
    """Connect to an existing live session using its WebSocket URL and session ID.

    Skips session initialization and connects directly to the WebSocket.
    """
    from gladiaio_sdk.v2.live.generated_types import LiveV2InitRequest, LiveV2InitResponse

    existing_session = LiveV2InitResponse(
      id=options.id,
      url=options.url,
      created_at=options.created_at or "",
    )
    init_options = LiveV2InitRequest(messages_config=options.messages_config)
    return LiveV2AsyncSession(
      options=init_options,
      http_client=self._http_client,
      ws_client=self._ws_client,
      existing_session=existing_session,
    )

  async def get(self, job_id: str) -> LiveV2Response:
    """Get a live job by ID.

    Args:
      job_id: The UUID of the live job.

    Returns:
      The full job response including status and result if done.
    """
    from gladiaio_sdk.v2.live.generated_types import LiveV2Response

    endpoint = self._core.build_job_endpoint(job_id)
    resp = await self._http_client.get(
      endpoint, {"request_timeout": self._options.live_timeouts.get}
    )
    return LiveV2Response.from_dict(resp.json())

  async def list(
    self, params: LiveV2ListParams | dict[str, Any] | None = None
  ) -> LiveV2ListResponse:
    """List live transcription jobs matching the given filters.

    Args:
      params: Optional filters and pagination as a ``LiveV2ListParams`` instance
        or a plain dict. Pass ``url`` from a previous response's ``next`` /
        ``first`` / ``current`` to follow pagination links.

    Returns:
      A paginated list of live jobs.
    """
    from gladiaio_sdk.v2.live.generated_types import LiveV2ListResponse

    endpoint = self._core.build_list_endpoint(params)
    resp = await self._http_client.get(
      endpoint, {"request_timeout": self._options.live_timeouts.list}
    )
    return LiveV2ListResponse.from_dict(resp.json())

  async def delete(self, job_id: str) -> bool:
    """Delete a live job.

    Args:
      job_id: The UUID of the live job to delete.

    Returns:
      True if the job was deleted successfully (HTTP 202), False otherwise.
    """
    endpoint = self._core.build_job_endpoint(job_id)
    resp = await self._http_client.delete(
      endpoint, {"request_timeout": self._options.live_timeouts.delete}
    )
    return resp.status_code == 202

  async def get_file(self, job_id: str) -> bytes:
    """Download the audio file for a live job.

    Args:
      job_id: The UUID of the live job.

    Returns:
      The raw audio file bytes.
    """
    endpoint = self._core.build_job_file_endpoint(job_id)
    resp = await self._http_client.get(
      endpoint, {"request_timeout": self._options.live_timeouts.get_file}
    )
    return resp.content
