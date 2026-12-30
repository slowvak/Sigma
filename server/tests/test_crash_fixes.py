"""Watcher survives bad events and renames; the volume cache stays bounded."""

import asyncio
from types import SimpleNamespace

import numpy as np

from server.api import volumes
from server.api.ws import ConnectionManager
from server.watcher import observer


def test_broadcast_survives_disconnect_during_send():
    manager = ConnectionManager()

    class Gone:
        async def send_text(self, _):
            manager.disconnect(self)
            raise RuntimeError("closed")

    manager.active_connections = [Gone()]
    asyncio.run(manager.broadcast({}))
    assert manager.active_connections == []


def test_watcher_keeps_running_after_an_error(monkeypatch):
    seen = []

    async def handle(path):
        seen.append(path)
        if path == "bad":
            raise ValueError("boom")

    monkeypatch.setattr(observer, "_handle_deletion", handle)

    async def scenario():
        queue = asyncio.Queue()
        task = asyncio.create_task(observer.process_events(queue, None))
        for path in ("bad", "good"):
            queue.put_nowait(("deleted", path))
        await asyncio.sleep(0.05)
        assert seen == ["bad", "good"] and not task.done()
        task.cancel()

    asyncio.run(scenario())


def test_rename_into_place_is_seen():
    events = []
    loop = SimpleNamespace(call_soon_threadsafe=lambda _, item: events.append(item))
    handler = observer.VolumeEventHandler(SimpleNamespace(put_nowait=None), loop)
    handler.on_moved(SimpleNamespace(is_directory=False, src_path="/d/a.part", dest_path="/d/a.nii.gz"))
    assert events == [("created", "/d/a.nii.gz")]


def test_cache_evicts_oldest_reloadable_only(monkeypatch):
    block = np.zeros(10, dtype=np.uint8)
    cache = {k: (block, {}) for k in ("resampled", "old", "new")}
    monkeypatch.setattr(volumes, "_volume_cache", cache)
    monkeypatch.setattr(volumes, "_path_registry", {"old": ("o", "nifti"), "new": ("n", "nifti")})
    monkeypatch.setattr(volumes, "_CACHE_LIMIT_BYTES", 5)
    volumes._evict("new")
    assert list(cache) == ["resampled", "new"]
