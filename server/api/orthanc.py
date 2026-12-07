# Copyright Bradley J Erickson, 2026.
"""Orthanc access for the viewport grid.

The browser never talks to Orthanc: CORS, the credentials and the auth gate
all sit server-side. Endpoints:
- GET  /api/v1/orthanc/patients/{patient_id}/studies   studies for a patient
- GET  /api/v1/orthanc/studies/{orthanc_id}/series     series in a study
- POST /api/v1/orthanc/series/{orthanc_id}/load        download, register as a volume
- POST /api/v1/orthanc/query                           find studies by patient name / MRN / accession
(Retrieving whole studies into the volume list is POST /api/v1/orthanc/retrieve in main.py,
which owns the catalog; it calls download_study() below.)
Orthanc errors surface as 502; there is no fallback.
"""

from __future__ import annotations

import hashlib
import io
import json
import tempfile
import zipfile
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from server import atna
from server.api.config import DEFAULT_CONFIG, get_config_data
from server.api.volumes import _ensure_loaded, _metadata_registry, register_volume
from server.catalog.models import VolumeMetadata

router = APIRouter(prefix="/api/v1/orthanc", tags=["orthanc"])

# Series downloaded from Orthanc (PHI): one folder per SeriesInstanceUID.
CACHE_ROOT = Path(tempfile.gettempdir()) / "sigma-orthanc"


def _client() -> httpx.Client:
    cfg = {**DEFAULT_CONFIG["dicom"], **get_config_data().get("dicom", {})}
    auth = (cfg["username"], cfg["password"]) if cfg["username"] else None
    return httpx.Client(base_url=cfg["orthanc_url"].rstrip("/"), auth=auth, timeout=120)


def _orthanc(method: str, path: str, **kw):
    try:
        with _client() as c:
            r = c.request(method, path, **kw)
            r.raise_for_status()
            return r
    except httpx.HTTPError as e:
        raise HTTPException(status_code=502, detail=f"Orthanc request {method} {path} failed: {e}")


class StudyQuery(BaseModel):
    patient_name: str = Field("", max_length=64)
    patient_id: str = Field("", max_length=64)   # MRN
    accession: str = Field("", max_length=64)


@router.post("/query")
def query_studies(request: Request, body: StudyQuery) -> list[dict]:
    """Study-level C-FIND equivalent. Name matches anywhere in the name; MRN and accession
    match as typed (the user may add * wildcards)."""
    q = {}
    if body.patient_name.strip():
        q["PatientName"] = f"*{body.patient_name.strip()}*"
    if body.patient_id.strip():
        q["PatientID"] = body.patient_id.strip()
    if body.accession.strip():
        q["AccessionNumber"] = body.accession.strip()
    if not q:
        raise HTTPException(status_code=422, detail="Enter a patient name, MRN or accession number")
    atna.emit(
        atna.EVENT_QUERY, atna.ACTION_EXECUTE,
        [atna.participant_from_request(request)],
        [{"id": "orthanc-query:" + ",".join(sorted(q)), "id_type": atna.ID_TYPE_PATIENT,
          "type_code": "2", "type_code_role": "3"}],
    )
    rows = _orthanc("POST", "/tools/find", json={
        "Level": "Study", "Query": q, "Expand": True, "Limit": 200}).json()
    studies = [{
        "orthanc_id": s["ID"],
        "study_uid": s["MainDicomTags"].get("StudyInstanceUID", ""),
        "study_date": s["MainDicomTags"].get("StudyDate", ""),
        "description": s["MainDicomTags"].get("StudyDescription", ""),
        "accession": s["MainDicomTags"].get("AccessionNumber", ""),
        "patient_name": s.get("PatientMainDicomTags", {}).get("PatientName", ""),
        "patient_id": s.get("PatientMainDicomTags", {}).get("PatientID", ""),
        "series_count": len(s.get("Series", [])),
    } for s in rows]
    studies.sort(key=lambda s: s["study_date"], reverse=True)
    return studies


def download_study(request: Request, orthanc_id: str) -> Path:
    """Download every instance of a study into the cache (once) and return its folder."""
    info = _orthanc("GET", f"/studies/{orthanc_id}").json()
    study_uid = info["MainDicomTags"]["StudyInstanceUID"]
    atna.emit(
        atna.EVENT_INSTANCES_ACCESSED, atna.ACTION_READ,
        [atna.participant_from_request(request)],
        [{"id": study_uid, "id_type": atna.ID_TYPE_STUDY, "type_code": "2", "type_code_role": "3"}],
    )
    folder = CACHE_ROOT / "studies" / hashlib.md5(study_uid.encode()).hexdigest()
    if not folder.exists():
        archive = _orthanc("GET", f"/studies/{orthanc_id}/archive").content
        partial = folder.with_name(folder.name + ".part")
        with zipfile.ZipFile(io.BytesIO(archive)) as z:
            z.extractall(partial)          # extractall drops absolute / '..' member paths
        partial.rename(folder)
    return folder


@router.get("/patients/{patient_id}/studies")
def patient_studies(patient_id: str) -> list[dict]:
    r = _orthanc("POST", "/tools/find", json={
        "Level": "Study", "Query": {"PatientID": patient_id}, "Expand": True})
    studies = [{
        "orthanc_id": s["ID"],
        "study_uid": s["MainDicomTags"].get("StudyInstanceUID", ""),
        "study_date": s["MainDicomTags"].get("StudyDate", ""),
        "description": s["MainDicomTags"].get("StudyDescription", ""),
    } for s in r.json()]
    studies.sort(key=lambda s: s["study_date"], reverse=True)  # newest first
    return studies


@router.get("/studies/{orthanc_id}/series")
def study_series(orthanc_id: str) -> list[dict]:
    series = []
    for s in _orthanc("GET", f"/studies/{orthanc_id}/series").json():
        t = s["MainDicomTags"]
        series.append({
            "orthanc_id": s["ID"],
            "series_uid": t.get("SeriesInstanceUID", ""),
            "description": t.get("SeriesDescription", ""),
            "modality": t.get("Modality", ""),
            "number": int(t["SeriesNumber"]) if str(t.get("SeriesNumber", "")).lstrip("-").isdigit() else 0,
            "instances": len(s.get("Instances", [])),
        })
    series.sort(key=lambda s: s["number"])
    return series


@router.post("/series/{orthanc_id}/load", response_model=VolumeMetadata)
def load_series(request: Request, orthanc_id: str) -> VolumeMetadata:
    """Download one series, register it as a volume (idempotent) and load it."""
    info = _orthanc("GET", f"/series/{orthanc_id}").json()
    series_uid = info["MainDicomTags"]["SeriesInstanceUID"]
    parent = _orthanc("GET", f"/studies/{info['ParentStudy']}").json()
    atna.emit(
        atna.EVENT_INSTANCES_ACCESSED, atna.ACTION_READ,
        [atna.participant_from_request(request)],
        [{"id": parent["MainDicomTags"].get("StudyInstanceUID", ""), "id_type": atna.ID_TYPE_STUDY,
          "type_code": "2", "type_code_role": "3"}],
    )

    vol_id = hashlib.md5(series_uid.encode()).hexdigest()[:12]
    if vol_id not in _metadata_registry:
        folder = CACHE_ROOT / hashlib.md5(series_uid.encode()).hexdigest()
        folder.mkdir(parents=True, exist_ok=True)
        archive = _orthanc("GET", f"/series/{orthanc_id}/archive").content
        with zipfile.ZipFile(io.BytesIO(archive)) as z:
            files = []
            for i, name in enumerate(n for n in z.namelist() if not n.endswith("/")):
                dest = folder / f"{i:05d}.dcm"
                dest.write_bytes(z.read(name))
                files.append(str(dest))
        files.sort()
        t = info["MainDicomTags"]
        meta = VolumeMetadata(
            id=vol_id,
            name=t.get("SeriesDescription") or series_uid,
            path=json.dumps(files),
            format="dicom_series",
            modality=t.get("Modality"),
            study_instance_uid=parent["MainDicomTags"].get("StudyInstanceUID"),
            series_instance_uid=series_uid,
            study_date=parent["MainDicomTags"].get("StudyDate"),
            series_description=t.get("SeriesDescription", ""),
            patient_id=parent.get("PatientMainDicomTags", {}).get("PatientID"),
        )
        register_volume(vol_id, meta, meta.path, "dicom_series")
    _ensure_loaded(vol_id)
    return _metadata_registry[vol_id]
