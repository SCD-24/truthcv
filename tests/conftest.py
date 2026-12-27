"""Shared fixtures: isolate the data volume per test and provide common test helpers."""

from __future__ import annotations

import pytest

FERNET_KEY = "h2oN5GQVeWVhciVjWNImtAmWFyPGlrWvDCq8vXuqfmo="


@pytest.fixture(autouse=True)
def data_dir(tmp_path, monkeypatch):
    """Point DATA_DIR at a temp dir so tests never touch the real ./data.

    Autouse: isolation now applies to every test automatically. Tests that
    need the temp path as a value can still request it explicitly (directly
    or via wrapper fixtures) and will receive this same per-test instance.
    """
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture()
def encrypted(monkeypatch):
    """Enable secretstore encryption with a deterministic test Fernet key."""
    monkeypatch.setenv("ENCRYPTION_KEY", FERNET_KEY)
    return FERNET_KEY


@pytest.fixture()
def mock_render_outputs(data_dir, monkeypatch):
    """Stub PDF/DOCX rendering so API tests verify 200 responses deterministically
    without depending on WeasyPrint/system libraries."""
    import truthcv.engines.render as render_pkg
    import truthcv.services.cover_letter as cover_letter_svc
    import truthcv.services.render_cv as render_cv_svc

    out_dir = data_dir / "outputs"
    out_dir.mkdir(parents=True, exist_ok=True)

    def _fake_pdf(html: str, filename: str = "cv.pdf"):
        dest = out_dir / filename
        dest.write_bytes(b"%PDF-1.4\n%stub\n")
        return dest

    def _fake_docx(html: str, filename: str = "cv.docx"):
        dest = out_dir / filename
        dest.write_bytes(b"PK\x03\x04stub")
        return dest

    for mod in (render_pkg, render_cv_svc, cover_letter_svc):
        monkeypatch.setattr(mod, "render_pdf", _fake_pdf)
        monkeypatch.setattr(mod, "render_docx", _fake_docx)
    monkeypatch.setattr(render_cv_svc, "verify_pdf", lambda path: [])
    return out_dir
