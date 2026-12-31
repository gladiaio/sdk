import json

from gladiaio_sdk.v2.prerecorded.generated_types import PreRecordedV2Response


def test_response_serialization_preserves_nested_transcription():
  payload = {
    "id": "fictional-job",
    "request_id": "fictional-request",
    "version": 2,
    "status": "done",
    "created_at": "2026-01-01T00:00:00Z",
    "kind": "pre-recorded",
    "result": {
      "metadata": {
        "audio_duration": 1.0,
        "number_of_distinct_channels": 1,
        "billing_time": 1.0,
        "transcription_time": 0.1,
      },
      "transcription": {
        "full_transcript": "Hello.",
        "languages": ["en"],
        "utterances": [],
        "future_field": "retained",
      },
    },
  }
  response = PreRecordedV2Response.from_dict(payload)

  assert response.to_dict() == payload
  assert json.loads(response.to_json()) == payload
