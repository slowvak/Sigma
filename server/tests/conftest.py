# Copyright Bradley J Erickson, 2026.
"""Shared test fixtures for server tests."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

# Tests exercise routers against non-PHI fixtures, not the JWT gate (auth.py self-checks cover that).
os.environ.setdefault("SIGMA_AUTH_DISABLED", "1")

# Ensure server package is importable from tests
sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))
