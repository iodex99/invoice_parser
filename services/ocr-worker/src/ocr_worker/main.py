"""Standalone document-processing worker (``invoice-parser-worker``).

Production installs run extraction in this separate process (its own Windows service, outbound network blocked by
a firewall rule for this executable) and start the API with ``IP_RUN_WORKER=0``. Workers share only the database
and the document store with the API; jobs are claimed atomically, so several worker processes can run at once.
"""

from __future__ import annotations

import logging
import signal
import threading

from local_api.config import get_settings
from local_api.db import make_engine, make_sessionmaker
from local_api.migrate import upgrade
from local_api.security import SecretBox
from local_api.worker import WorkerPool


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    settings = get_settings()
    settings.ensure_dirs()
    engine = make_engine(settings.db_url)
    upgrade(engine)  # idempotent; the API does the same, whichever starts first
    pool = WorkerPool(settings, make_sessionmaker(engine), SecretBox(settings.keys_dir))
    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    pool.start()
    logging.getLogger(__name__).info("worker started with %d thread(s)", settings.workers)
    stop.wait()
    pool.stop(timeout=30)
    engine.dispose()


if __name__ == "__main__":
    run()
