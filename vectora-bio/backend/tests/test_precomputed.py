"""Build-time answers: recorded through the API, then served instead of recomputing."""

import json

from fastapi.testclient import TestClient

from app.config import get_settings
from app.services.precomputed import MANIFEST, data_fingerprint, get_precomputed


def _app_client():
    from app.main import create_app

    get_settings.cache_clear()
    get_precomputed.cache_clear()
    return TestClient(create_app())


def _record(tmp_path, monkeypatch, requests):
    record = tmp_path / "precomputed"
    monkeypatch.setenv("PRECOMPUTE_RECORD_DIR", str(record))
    with _app_client() as client:
        live = [client.post(path, json=body) if body is not None else client.get(path) for path, body in requests]
    monkeypatch.delenv("PRECOMPUTE_RECORD_DIR")
    return record, live


SIMILARITY = ("/api/similarity/compounds", {"compound_id": "CMPD_A1", "top_k": 3})
OVERVIEW = ("/api/profiles/genetic/GUIDE_G1_1", None)


def test_recorded_answers_are_served_without_recomputing(loaded_data, tmp_path, monkeypatch):
    record, (similarity, overview) = _record(tmp_path, monkeypatch, [SIMILARITY, OVERVIEW])
    assert similarity.status_code == overview.status_code == 200
    (record / MANIFEST).write_text(json.dumps({"entries": 2, "data": data_fingerprint(loaded_data.processed_dir)}))

    monkeypatch.setenv("PRECOMPUTED_DIR", str(record))
    with _app_client() as client:
        # Same request with a default spelled out: still the same canonical key.
        hit = client.post(SIMILARITY[0], json={**SIMILARITY[1], "annotated_only": False})
        assert hit.headers.get("x-precomputed") == "1"
        assert hit.json() == similarity.json()

        plain = client.post(SIMILARITY[0], json=SIMILARITY[1], headers={"Accept-Encoding": "identity"})
        assert plain.headers.get("x-precomputed") == "1" and "content-encoding" not in plain.headers
        assert plain.json() == similarity.json()

        cached = client.get(OVERVIEW[0])
        assert cached.headers.get("x-precomputed") == "1"
        assert cached.json() == overview.json()
        assert "max-age" in cached.headers["cdn-cache-control"]

        # Anything not precomputed still computes live.
        custom = client.post(SIMILARITY[0], json={"compound_id": "CMPD_A1", "top_k": 2})
        assert custom.status_code == 200 and "x-precomputed" not in custom.headers
        assert len(custom.json()["predictions"]) == 2


def test_answers_built_from_other_data_are_ignored(loaded_data, tmp_path, monkeypatch):
    record, _ = _record(tmp_path, monkeypatch, [SIMILARITY])
    (record / MANIFEST).write_text(json.dumps({"entries": 1, "data": {"profiles/old.parquet": 1}}))

    monkeypatch.setenv("PRECOMPUTED_DIR", str(record))
    with _app_client() as client:
        response = client.post(*SIMILARITY[:1], json=SIMILARITY[1])
        assert response.status_code == 200
        assert "x-precomputed" not in response.headers
