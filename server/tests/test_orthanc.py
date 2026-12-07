# Copyright Bradley J Erickson, 2026.
"""Orthanc proxy: studies are sorted newest-first and Orthanc failures surface as 502."""
import httpx
import pytest
from fastapi import HTTPException

from server.api import orthanc


class _Resp:
    def __init__(self, data): self._d = data
    def json(self): return self._d


def test_patient_studies_newest_first(monkeypatch):
    rows = [
        {"ID": "a", "MainDicomTags": {"StudyInstanceUID": "1", "StudyDate": "20230101"}},
        {"ID": "b", "MainDicomTags": {"StudyInstanceUID": "2", "StudyDate": "20240601", "StudyDescription": "MR"}},
    ]
    monkeypatch.setattr(orthanc, "_orthanc", lambda *a, **k: _Resp(rows))
    out = orthanc.patient_studies("P1")
    assert [s["orthanc_id"] for s in out] == ["b", "a"]
    assert out[0]["description"] == "MR"


def test_study_series_sorted_by_number(monkeypatch):
    rows = [
        {"ID": "s2", "MainDicomTags": {"SeriesInstanceUID": "u2", "SeriesNumber": "5"}, "Instances": ["i"]},
        {"ID": "s1", "MainDicomTags": {"SeriesInstanceUID": "u1", "SeriesNumber": "2", "SeriesDescription": "T1"}, "Instances": ["i", "j"]},
    ]
    monkeypatch.setattr(orthanc, "_orthanc", lambda *a, **k: _Resp(rows))
    out = orthanc.study_series("st")
    assert [s["series_uid"] for s in out] == ["u1", "u2"]
    assert out[0]["instances"] == 2


def test_orthanc_unreachable_is_502(monkeypatch):
    class Boom:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def request(self, *a, **k): raise httpx.ConnectError("down")
    monkeypatch.setattr(orthanc, "_client", lambda: Boom())
    with pytest.raises(HTTPException) as e:
        orthanc._orthanc("GET", "/system")
    assert e.value.status_code == 502


def test_query_builds_orthanc_query_and_requires_a_field(monkeypatch):
    seen = {}
    def fake(method, path, **kw):
        seen.update(path=path, body=kw["json"])
        return _Resp([{"ID": "s1", "MainDicomTags": {"StudyDate": "20240101", "AccessionNumber": "A1"},
                       "PatientMainDicomTags": {"PatientName": "DOE^JANE", "PatientID": "M1"}, "Series": ["x", "y"]}])
    monkeypatch.setattr(orthanc, "_orthanc", fake)
    monkeypatch.setattr(orthanc.atna, "emit", lambda *a, **k: None)
    monkeypatch.setattr(orthanc.atna, "participant_from_request", lambda r: {})
    out = orthanc.query_studies(None, orthanc.StudyQuery(patient_name=" doe ", patient_id="M1"))
    assert seen["path"] == "/tools/find"
    assert seen["body"]["Query"] == {"PatientName": "*doe*", "PatientID": "M1"}
    assert out[0]["patient_name"] == "DOE^JANE" and out[0]["series_count"] == 2 and out[0]["accession"] == "A1"
    with pytest.raises(HTTPException) as e:
        orthanc.query_studies(None, orthanc.StudyQuery())
    assert e.value.status_code == 422
