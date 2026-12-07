"""Service entry point for the license agent (``invoice-parser-license-agent``)."""

from __future__ import annotations

import logging
import os
from pathlib import Path

from . import __version__
from .agent import Agent, ControlPlane
from .licence import LicenseStore, load_keyring


def _data_dir() -> Path:
    if os.environ.get("IP_DATA_DIR"):
        return Path(os.environ["IP_DATA_DIR"])
    return Path(os.environ.get("PROGRAMDATA") or Path.home()) / "InvoiceParser" / "data"


def build_agent() -> Agent:
    data = _data_dir()
    url = os.environ.get("IP_LICENSE_SERVER_URL")
    return Agent(
        LicenseStore(data),
        load_keyring(allow_test_keys=os.environ.get("IP_LICENSE_ALLOW_TEST_KEYS") == "1"),
        ControlPlane(url) if url else None,
        os.environ.get("IP_APP_VERSION", __version__),
        updates_dir=data.parent / "updates",
        channel=os.environ.get("IP_UPDATE_CHANNEL", "stable"),
    )


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    build_agent().run_forever()


if __name__ == "__main__":
    run()
