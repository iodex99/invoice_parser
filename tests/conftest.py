"""Shared test fixtures.

The synthetic invoice generator lives in tests/synthetic-invoices (a hyphenated folder, so it is loaded by path).
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parents[1]
SYNTH_DIR = ROOT / "tests" / "synthetic-invoices"


def _load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(f"synthetic_{name}", SYNTH_DIR / f"{name}.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="session")
def synth() -> ModuleType:
    return _load("generate")


@pytest.fixture(scope="session")
def synth_eval() -> ModuleType:
    return _load("evaluate")
