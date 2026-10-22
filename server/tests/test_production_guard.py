"""auth.py refuses to load in production with a published JWT secret or auth off (N-20).

Runs the import in a subprocess: the guard is module-level and ends in SystemExit.
"""

import os
import subprocess
import sys
from pathlib import Path

SERVER = Path(__file__).resolve().parents[1]
DEFAULT = "flowsigma-enterprise-jwt-key-change-in-production"
STRONG = "K7v2v0m1Q9xR4tYb8sLpN6wZ3cJ5hF1a"


def _load(**env):
    clean = {k: v for k, v in os.environ.items()
             if k not in ("FLOWSIGMA_DEPLOYMENT", "JWT_SECRET", "SIGMA_AUTH_DISABLED")}
    return subprocess.run([sys.executable, "-c", "import auth"], cwd=SERVER,
                          env={**clean, **env}, capture_output=True, text=True)


def test_production_refuses_published_secret():
    r = _load(FLOWSIGMA_DEPLOYMENT="production", JWT_SECRET=DEFAULT)
    assert r.returncode != 0 and "published default" in r.stderr


def test_production_refuses_auth_disabled():
    r = _load(FLOWSIGMA_DEPLOYMENT="production", JWT_SECRET=STRONG, SIGMA_AUTH_DISABLED="1")
    assert r.returncode != 0 and "SIGMA_AUTH_DISABLED" in r.stderr


def test_production_accepts_strong_secret():
    assert _load(FLOWSIGMA_DEPLOYMENT="production", JWT_SECRET=STRONG).returncode == 0


def test_demo_tolerates_published_secret():
    assert _load(JWT_SECRET=DEFAULT).returncode == 0
