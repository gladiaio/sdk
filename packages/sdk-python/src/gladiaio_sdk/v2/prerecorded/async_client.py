"""Pre-recorded V2 async client implementation."""

from __future__ import annotations

import asyncio
import re
import uuid
import warnings
from pathlib import Path
from typing import Any, BinaryIO, final
from urllib.parse import urlparse

from gladiaio_sdk.client_options import GladiaClientOptions, QueryParams
from gladiaio_sdk.network import AsyncHttpClient

from .core import (
  UNSET_PRERECORDED_FLOW_TIMEOUT,
  PreRecordedV2Core,
  PreRecordedV2TranscriptionOptions,
  resolve_prerecorded_flow_timeout,
)
from .generated_types import (
  PreRecordedV2AudioUploadResponse,
  PreRecordedV2InitTranscriptionRequest,
  PreRecordedV2InitTranscriptionResponse,
  PreRecordedV2ListParams,
  PreRecordedV2ListResponse,
  PreRecordedV2Response,
)


@final
class PreRecordedV2AsyncClient:
  """Async client for the Gladia Pre-Recorded V2 API.

  Provides methods to create, poll, retrieve, list, and delete
  pre-recorded transcription jobs.
  """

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
    self._options = options
    self._core = PreRecordedV2Core()

  async def transcribe(
    self,
    audio_url: str | Path | BinaryIO,
    options: PreRecordedV2TranscriptionOptions | dict[str, Any] | None = None,
    *,
    interval: float = 3.0,
    timeout: float | None | object = UNSET_PRERECORDED_FLOW_TIMEOUT,
  ) -> PreRecordedV2Response:
    """Transcribe from a local file, URL, or bytes (file-like).

    If ``audio_url`` is a local file (path or file-like), it is uploaded first; then
    create and poll is called. If ``audio_url`` is a URL (http/https), create and poll
    is used directly with that URL.

    Args:
      audio_url: A local file path (Path), an open binary file object, or a URL (str). A file path
        as a str is deprecated. Never pass untrusted input here: it could read any local file.
      options: Request fields for the pre-recorded job, as
        :class:`~gladiaio_sdk.v2.prerecorded.core.PreRecordedV2TranscriptionOptions` or a JSON-serializable
        dict (same keys as the API). Omitted keys use API defaults. Commonly used blocks:

        ``language_config`` — Source language selection (see :class:`~gladiaio_sdk.v2.prerecorded.generated_types.PreRecordedV2LanguageConfig`):

        - ``languages`` (``list[str]``, optional): ISO 639-1 language codes. One code fixes the language
          for the whole file; omit or pass multiple codes per the API’s detection rules. Valid values are
          ``PreRecordedV2TranscriptionLanguageCode`` in ``generated_types`` (e.g. ``"en"``, ``"fr"``, ``"zh"``).
        - ``code_switching`` (``bool``, optional): When ``languages`` does **not** pin a single language:
          if ``True``, language is re-estimated per utterance; if ``False`` (or omitted), detection uses the
          first utterance for the rest. Ignored when a single language is set in ``languages``.

        ``diarization`` (``bool``): When ``True``, speaker diarization runs so segments include speaker labels.

        ``diarization_config`` (used when ``diarization`` is enabled):

        - ``number_of_speakers`` (``int``, optional): Treat the recording as having exactly this many
          speakers (helps stability when count is known).
        - ``min_speakers`` (``int``, optional): Lower bound on the number of distinct speakers.
        - ``max_speakers`` (``int``, optional): Upper bound on the number of distinct speakers.

        ``translation`` (**beta**, ``bool``): When ``True``, translated text is produced per
        ``translation_config``.

        ``translation_config`` (required fields when ``translation`` is ``True``):

        - ``target_languages`` (``list[str]``, required): ISO 639-1 codes for output languages (e.g.
          ``["fr", "en"]``). Allowed codes are ``PreRecordedV2TranslationLanguageCode`` (same broad set as
          transcription, plus e.g. ``"wo"`` where the schema allows it).
        - ``model`` (``str``, optional): ``"base"`` or ``"enhanced"`` — trade-off between speed/cost and
          quality for the translation model.
        - ``match_original_utterances`` (``bool``, optional): Align translated chunks with original
          utterance boundaries.
        - ``lipsync`` (``bool``, optional): Request lipsync-oriented translation output when supported.
        - ``context_adaptation`` (``bool``, optional): Use domain/context signals to steer terminology and phrasing.
        - ``context`` (``str``, optional): Free-text scene description or domain notes (e.g. *“Business meeting
          discussing quarterly results”*) consumed when context adaptation is enabled.
        - ``informal`` (``bool``, optional): Prefer informal/register forms in the target language when available.

        ``subtitles`` (``bool``): When ``True``, subtitle artifacts are generated according to ``subtitles_config``.

        ``subtitles_config``:

        - ``formats`` (``list[str]``, optional): Output formats; each entry is ``"srt"`` or ``"vtt"``.
        - ``minimum_duration`` / ``maximum_duration`` (``float``, optional): Per-cue duration bounds in seconds.
        - ``maximum_characters_per_row`` (``int``, optional): Line length limit for captions.
        - ``maximum_rows_per_caption`` (``int``, optional): Max lines stacked per cue.
        - ``style`` (``str``, optional): ``"default"`` or ``"compliance"`` (compliance-oriented SRT layout;
          see API docs / Library of Congress FDD reference in schema comments).

      interval: Seconds between polling attempts (default: 3.0).
      timeout: Maximum seconds to wait while polling for job completion after the job is
        submitted. If omitted, uses ``GladiaClientOptions.prerecorded_timeouts.transcribe``.
        ``None`` means no deadline. Upload and create use ``prerecorded_timeouts`` HTTP limits.

    Returns:
      The completed job response.
    """
    if isinstance(options, dict):
      base = dict(options)
    else:
      opts = options if options is not None else PreRecordedV2TranscriptionOptions()
      base = opts.to_dict()

    if isinstance(audio_url, str) and not self._core.is_url(audio_url):
      warnings.warn(
        "Passing a file path as a str to transcribe() is deprecated and will be removed in a future"
        " major version: use pathlib.Path(path) instead. Never pass untrusted input to transcribe():"
        " it could read any local file.",
        DeprecationWarning,
        stacklevel=2,
      )

    if isinstance(audio_url, (str, Path)) and self._core.is_url(str(audio_url)):
      job_audio_url = str(audio_url)
    else:
      job_audio_url = (await self.upload_file(audio_url)).audio_url

    body = {**base, "audio_url": job_audio_url}
    flow_timeout = resolve_prerecorded_flow_timeout(
      timeout,
      configured=self._options.prerecorded_timeouts.transcribe,
    )
    return await self.create_and_poll(body, interval=interval, timeout=flow_timeout)

  async def create(
    self, options: PreRecordedV2InitTranscriptionRequest | dict[str, Any]
  ) -> PreRecordedV2InitTranscriptionResponse:
    """Create a new pre-recorded transcription job.

    Args:
      options: The transcription request parameters (or a dict including `audio_url`
        for direct API use). Can be a :class:`PreRecordedV2InitTranscriptionRequest` or a payload dict.

    Returns:
      A response containing the job `id` and `result_url` to poll.
    """
    body = self._core.prepare_create_body(options)
    resp = await self._http_client.post(
      "/v2/pre-recorded",
      json=body,
      # Same key on every retry, so that a retry cannot create (and bill) a second job
      headers={"Idempotency-Key": str(uuid.uuid4())},
      request_timeout=self._options.prerecorded_timeouts.create,
    )
    return PreRecordedV2InitTranscriptionResponse.from_json(resp.content)

  async def upload_file(self, audio_url: str | Path | BinaryIO) -> PreRecordedV2AudioUploadResponse:
    """Upload a local file and return an audio URL for transcription.

    Args:
      audio_url: A local file path (str or Path) or an open binary file object.
        URLs are not accepted; use :meth:`create` with ``audio_url`` for URL-based transcription.

    Returns:
      The :class:`PreRecordedV2AudioUploadResponse` containing the ``audio_url`` and ``audio_metadata``.

    Raises:
      ValueError: If ``audio_url`` is a URL or otherwise not a valid local file input.
    """
    file_path, file_obj = self._core.validate_file_input(audio_url)

    if file_path and self._core.is_url(file_path):
      raise ValueError(
        "upload_file only accepts a local file (path or file object). "
        "URLs are not supported; use create() with audio_url for URL-based transcription."
      )

    if file_path:
      filename, content_type = self._core.prepare_file_for_upload(file_path)
      with open(file_path, "rb") as f:
        files = {"audio": (filename, f, content_type)}
        resp = await self._http_client.post(
          "/v2/upload",
          files=files,
          request_timeout=self._options.prerecorded_timeouts.upload_file,
        )
    elif file_obj:
      filename, content_type = self._core.prepare_file_object_for_upload(file_obj)
      files = {"audio": (filename, file_obj, content_type)}
      resp = await self._http_client.post(
        "/v2/upload",
        files=files,
        request_timeout=self._options.prerecorded_timeouts.upload_file,
      )
    else:
      raise ValueError("Invalid file input")
    return PreRecordedV2AudioUploadResponse.from_json(resp.content)

  async def get(self, job_id: str) -> PreRecordedV2Response:
    """Get a pre-recorded transcription job by ID.

    Args:
      job_id: The UUID of the transcription job.

    Returns:
      The full job response including status and result if done.
    """
    endpoint = self._core.build_job_endpoint(job_id)
    resp = await self._http_client.get(
      endpoint,
      {"request_timeout": self._options.prerecorded_timeouts.get},
    )
    return PreRecordedV2Response.from_dict(resp.json())

  async def list(
    self, params: PreRecordedV2ListParams | dict[str, Any] | None = None
  ) -> PreRecordedV2ListResponse:
    """List pre-recorded transcription jobs matching the given filters.

    Args:
      params: Optional filters and pagination as a ``PreRecordedV2ListParams``
        instance or a plain dict. Pass ``url`` from a previous response's
        ``next`` / ``first`` / ``current`` to follow pagination links.

    Returns:
      A paginated list of pre-recorded jobs.
    """
    endpoint = self._core.build_list_endpoint(params)
    resp = await self._http_client.get(
      endpoint,
      {"request_timeout": self._options.prerecorded_timeouts.list},
    )
    return PreRecordedV2ListResponse.from_dict(resp.json())

  async def delete(self, job_id: str) -> bool:
    """Delete a pre-recorded transcription job.

    Args:
      job_id: The UUID of the transcription job to delete.

    Returns:
      True if the job was deleted successfully (HTTP 202), False otherwise.
    """
    endpoint = self._core.build_job_endpoint(job_id)
    resp = await self._http_client.delete(
      endpoint,
      {"request_timeout": self._options.prerecorded_timeouts.delete},
    )
    return resp.status_code == 202

  async def get_file(self, job_id: str) -> bytes:
    """Download the audio file for a pre-recorded transcription job.

    Args:
      job_id: The UUID of the transcription job.

    Returns:
      The raw audio file bytes.
    """
    endpoint = self._core.build_job_file_endpoint(job_id)
    resp = await self._http_client.get(
      endpoint,
      {"request_timeout": self._options.prerecorded_timeouts.get_file},
    )
    return resp.content

  async def poll(
    self,
    job_id: str,
    *,
    interval: float = 3.0,
    timeout: float | None | object = UNSET_PRERECORDED_FLOW_TIMEOUT,
  ) -> PreRecordedV2Response:
    """Poll a pre-recorded transcription job until it completes.

    Repeatedly fetches the job status until it reaches "done" or "error".

    Args:
      job_id: The UUID of the transcription job.
      interval: Seconds between polling attempts (default: 3.0).
      timeout: Maximum seconds before raising TimeoutError. If omitted, uses
        ``GladiaClientOptions.prerecorded_timeouts.poll``. ``None`` means no deadline.

    Returns:
      The completed job response.

    Raises:
      TimeoutError: If the job does not complete within the timeout.
      Exception: If the job status is "error".
    """
    poll_timeout = resolve_prerecorded_flow_timeout(
      timeout,
      configured=self._options.prerecorded_timeouts.poll,
    )
    loop = asyncio.get_event_loop()
    start = loop.time()
    while True:
      result = await self.get(job_id)
      if self._core.is_job_successful(result.status):
        return result
      if self._core.is_job_failed(result.status):
        error_msg = self._core.create_job_error_message(job_id, result.error_code)
        raise Exception(error_msg)
      if poll_timeout is not None and (loop.time() - start) >= poll_timeout:
        timeout_msg = self._core.create_timeout_error_message(job_id, poll_timeout)
        raise TimeoutError(timeout_msg)
      await asyncio.sleep(interval)

  async def create_and_poll(
    self,
    options: PreRecordedV2InitTranscriptionRequest | dict[str, Any],
    *,
    interval: float = 3.0,
    timeout: float | None | object = UNSET_PRERECORDED_FLOW_TIMEOUT,
  ) -> PreRecordedV2Response:
    """Create a pre-recorded transcription job and poll until completion.

    Convenience method that combines `create` and `poll`.

    Args:
      options: The transcription request parameters (or a dict including `audio_url`
        for direct API use). Can be a :class:`PreRecordedV2InitTranscriptionRequest` or a payload dict.
      interval: Seconds between polling attempts (default: 3.0).
      timeout: Maximum seconds for create plus polling. If omitted, uses
        ``GladiaClientOptions.prerecorded_timeouts.create_and_poll``. ``None`` means no deadline.

    Returns:
      The completed job response.
    """
    flow_timeout = resolve_prerecorded_flow_timeout(
      timeout,
      configured=self._options.prerecorded_timeouts.create_and_poll,
    )
    init_response = await self.create(options)
    return await self.poll(init_response.id, interval=interval, timeout=flow_timeout)
