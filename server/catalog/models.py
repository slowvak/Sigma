# Copyright Bradley J Erickson, 2026.
"""Data models for volume catalog entries."""

from __future__ import annotations

from pydantic import BaseModel, Field


class VolumeMetadata(BaseModel):
    """Metadata for a cataloged volume."""

    id: str
    name: str
    path: str
    format: str  # "nifti" or "dicom"
    dimensions: list[int] | None = None
    voxel_spacing: list[float] | None = None
    dtype: str | None = None
    modality: str | None = None
    window_center: float | None = None
    window_width: float | None = None
    data_min: float | None = None
    data_max: float | None = None
    study_instance_uid: str | None = None
    series_instance_uid: str | None = None
    orientation_label: str | None = None
    relative_path: str | None = None
    # RAS+ world position (mm) of voxel [0,0,0]; with voxel_spacing it places every slice.
    origin: list[float] | None = None
    # RAS+ axis the series was acquired along (0 sagittal, 1 coronal, 2 axial); set once loaded.
    slice_axis: int | None = None
    study_date: str | None = None
    series_description: str | None = None
    patient_id: str | None = None


class SegmentationMetadata(BaseModel):
    """Metadata for a discovered companion segmentation."""

    id: str
    name: str
    path: str
    volume_id: str
    dimensions: list[int] | None = None
    labels: list[dict] = Field(default_factory=list)
