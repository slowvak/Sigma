# Copyright Bradley J Erickson, 2026.
"""The grid shows a series in the plane it was acquired in: slice_axis comes from the file's
geometry, not from voxel spacing (a 1 mm isotropic sagittal series has no coarsest axis)."""
import nibabel as nib
import numpy as np
import pytest

from server.loaders.nifti_loader import load_nifti_volume


def _write(tmp_path, affine, name):
    path = tmp_path / name
    nib.save(nib.Nifti1Image(np.random.rand(8, 9, 10).astype(np.float32), affine), str(path))
    return path


@pytest.mark.parametrize("third_axis,expected", [(0, 0), (1, 1), (2, 2)])
def test_slice_axis_is_the_files_third_voxel_axis(tmp_path, third_axis, expected):
    # Isotropic 1 mm voxels; only the direction of voxel axis k differs.
    aff = np.eye(4)
    aff[:3, :3] = 0
    order = [a for a in (0, 1, 2) if a != third_axis] + [third_axis]
    for voxel_axis, world_axis in enumerate(order):
        aff[world_axis, voxel_axis] = 1.0
    _, meta = load_nifti_volume(_write(tmp_path, aff, f"k{third_axis}.nii.gz"))
    assert meta["slice_axis"] == expected
