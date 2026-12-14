"""Security tests for GET /api/download/{name} filename allowlist."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from truthcv.adapters.http.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    return TestClient(app), tmp_path


@pytest.mark.parametrize(
    "forbidden",
    [
        "secrets.enc",
        "secrets.enc.v1.bak",
        "truth.yaml",
        "truth.json",
        "answers.yaml",
        "screenings.json",
        "applications.json",
        "agent_config.json",
        "cv.render.html",
        "posting.txt",
    ],
)
def test_download_refuses_non_document_data_files(client, forbidden):
    http, data_dir = client
    (data_dir / forbidden).write_text("sensitive", encoding="utf-8")
    resp = http.get(f"/api/download/{forbidden}")
    assert resp.status_code == 404


@pytest.mark.parametrize(
    "allowed",
    [
        "cv.pdf",
        "cv.docx",
        "cv_a1d902f4d61a.pdf",
        "cover_letter.pdf",
        "cover_letter_screening_06b472f6e8b6_6b93bcadf03e47d6.pdf",
        "canonical_cv.pdf",
        "canonical_cv.docx",
        "jobs_79f27a2cdc33_2026_CV_v2.pdf",
        "profile.pdf",
    ],
)
def test_download_serves_allowed_documents(client, allowed):
    http, data_dir = client
    (data_dir / allowed).write_bytes(b"%PDF-1.4 test")
    resp = http.get(f"/api/download/{allowed}")
    assert resp.status_code == 200
    assert resp.content == b"%PDF-1.4 test"
