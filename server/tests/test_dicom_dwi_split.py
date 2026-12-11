# Copyright Bradley J Erickson, 2026.
"""A DWI series (several b-values per slice position under one SeriesInstanceUID)
is discovered as one volume per b-value, not collapsed to one image per position."""

from pathlib import Path

import numpy as np
import pydicom
from pydicom.uid import ExplicitVRLittleEndian

from server.loaders.dicom_loader import discover_dicom_series, load_dicom_series


def _slice(folder: Path, name: str, z: float, b: float | None = None,
           itype: list[str] | None = None) -> None:
    ds = pydicom.Dataset()
    ds.SOPInstanceUID = f"1.2.3.{name}"
    ds.SeriesInstanceUID = "1.2.3.99"
    ds.StudyInstanceUID = "1.2.3.98"
    ds.Modality = "MR"
    ds.Rows = ds.Columns = 8
    ds.BitsAllocated = ds.BitsStored = 16
    ds.HighBit = 15
    ds.PixelRepresentation = 0
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.PixelSpacing = [1.0, 1.0]
    ds.SliceThickness = 3.0
    ds.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
    ds.ImagePositionPatient = [0.0, 0.0, z]
    if b is not None:
        ds.DiffusionBValue = b
    if itype is not None:
        ds.ImageType = itype
    ds.PixelData = np.full((8, 8), int(b or 0) + 1, dtype=np.uint16).tobytes()
    ds.file_meta = pydicom.Dataset()
    ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds.file_meta.MediaStorageSOPClassUID = "1.2.840.10008.5.1.4.1.1.4"
    ds.file_meta.MediaStorageSOPInstanceUID = ds.SOPInstanceUID
    ds.save_as(str(folder / f"{name}.dcm"), write_like_original=False)


def test_each_b_value_is_its_own_volume(tmp_path: Path) -> None:
    for i in range(6):
        for b in (0.0, 1000.0):
            _slice(tmp_path, f"s{i}b{int(b)}", 3.0 * i, b)

    found = sorted(discover_dicom_series(tmp_path), key=lambda s: s["b_value"])

    assert [s["b_value"] for s in found] == [0.0, 1000.0]
    assert [s["name"] for s in found] == ["1.2.3.99 (b=0)", "1.2.3.99 (b=1000)"]
    assert all(len(s["files"]) == 6 for s in found)
    assert {s["series_uid"] for s in found} == {"1.2.3.99"}
    data, meta = load_dicom_series(found[1]["files"])
    assert meta["dimensions"][2] == 6 and data.max() == 1001


def test_single_b_value_keeps_plain_name(tmp_path: Path) -> None:
    for i in range(6):
        _slice(tmp_path, f"s{i}", 3.0 * i, 1000.0)

    (only,) = discover_dicom_series(tmp_path)

    assert only["name"] == "1.2.3.99"


def test_magnitude_and_phase_become_separate_volumes(tmp_path: Path) -> None:
    for i in range(6):
        _slice(tmp_path, f"m{i}", 3.0 * i, itype=["ORIGINAL", "PRIMARY", "SW_M_FFE", "SW_M"])
        _slice(tmp_path, f"p{i}", 3.0 * i, itype=["ORIGINAL", "PRIMARY", "SW_P_FFE", "SW_P"])

    found = sorted(discover_dicom_series(tmp_path), key=lambda s: s["name"])

    assert [s["name"] for s in found] == ["1.2.3.99 (SW_M)", "1.2.3.99 (SW_P)"]
    assert all(len(s["files"]) == 6 for s in found)


def test_mixed_image_types_at_distinct_positions_stay_one_volume(tmp_path: Path) -> None:
    for i in range(6):
        kind = "PRIMARY" if i % 2 else "SECONDARY"
        _slice(tmp_path, f"s{i}", 3.0 * i, itype=["ORIGINAL", kind])

    (only,) = discover_dicom_series(tmp_path)

    assert only["name"] == "1.2.3.99" and len(only["files"]) == 6
