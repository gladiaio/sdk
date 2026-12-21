"""Job IDs must be UUIDs before being interpolated into request paths (path traversal guard)."""

from __future__ import annotations

import pytest

from gladiaio_sdk.v2.core import V2JobCore, validate_job_id

VALID_ID = "45463597-20b7-4af7-b3b3-f5fb778203ab"

INVALID_IDS = [
  "",
  "job-id",
  "../upload",
  "..",
  "../../v1/history",
  f"{VALID_ID}/../../v2/upload",
  f"{VALID_ID}/file",
  f"{VALID_ID}?x=1",
  f"{VALID_ID}#x",
  f"{VALID_ID}%2F..",
  f" {VALID_ID}",
  f"{VALID_ID}\n",
  "/etc/passwd",
  "https://attacker.example/x",
  "//attacker.example/x",
  None,
  123,
]


@pytest.mark.parametrize("job_id", [VALID_ID, VALID_ID.upper()])
def test_validate_job_id_accepts_uuid(job_id: str) -> None:
  assert validate_job_id(job_id) == job_id


@pytest.mark.parametrize("job_id", INVALID_IDS)
def test_validate_job_id_rejects_non_uuid(job_id: object) -> None:
  with pytest.raises(ValueError):
    validate_job_id(job_id)


def test_build_job_endpoints_with_valid_id() -> None:
  core = V2JobCore(base_path="/v2/pre-recorded", kind="Pre-recorded")
  assert core.build_job_endpoint(VALID_ID) == f"/v2/pre-recorded/{VALID_ID}"
  assert core.build_job_file_endpoint(VALID_ID) == f"/v2/pre-recorded/{VALID_ID}/file"


@pytest.mark.parametrize("job_id", INVALID_IDS)
def test_build_job_endpoints_reject_invalid_id(job_id: object) -> None:
  core = V2JobCore(base_path="/v2/live", kind="Live")
  with pytest.raises(ValueError):
    core.build_job_endpoint(job_id)  # type: ignore[arg-type]
  with pytest.raises(ValueError):
    core.build_job_file_endpoint(job_id)  # type: ignore[arg-type]


@pytest.mark.parametrize("kind", ["prerecorded", "live"])
@pytest.mark.parametrize("method", ["get", "delete", "get_file"])
def test_clients_reject_invalid_id_before_any_request(kind: str, method: str) -> None:
  from gladiaio_sdk import GladiaClient

  client = getattr(GladiaClient(api_key="test", api_url="http://127.0.0.1:1"), kind)()
  with pytest.raises(ValueError):
    getattr(client, method)("../upload")
