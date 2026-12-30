"""Saving a segmentation for a not-yet-loaded volume uses the loaded geometry."""

import asyncio

import numpy as np

from server.api import segmentations, volumes


def test_save_uses_metadata_refined_by_load(monkeypatch):
    stale, fresh = object(), type("Meta", (), {"dimensions": [1, 1, 1], "path": "p", "format": "nifti"})()
    registry, cache, used = {"v": stale}, {}, []

    def load(vid):
        registry[vid] = fresh
        cache[vid] = (np.zeros((1, 1, 1)), {})

    def save(meta, *_):
        used.append(meta)
        raise ValueError("stop here")

    class Request:
        state = None

        async def body(self):
            return b"\x00"

    monkeypatch.setattr(volumes, "_metadata_registry", registry)
    monkeypatch.setattr(volumes, "_volume_cache", cache)
    monkeypatch.setattr(volumes, "_path_registry", {"v": ("p", "nifti")})
    monkeypatch.setattr(volumes, "_ensure_loaded", load)
    monkeypatch.setattr(volumes, "require_volume_access", lambda *_: None)
    monkeypatch.setattr(segmentations, "_save_nifti_seg", save)

    try:
        asyncio.run(segmentations.save_segmentation("v", Request(), filename="s"))
    except Exception:
        pass
    assert used == [fresh]
