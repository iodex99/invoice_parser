"""Background extraction workers. Each runs in its own thread with its own database session; jobs are claimed
atomically from the persistent queue, so several workers (or several service processes) never take the same job."""

from __future__ import annotations

import logging
import threading
from typing import Any

from sqlalchemy import update
from sqlalchemy.orm import sessionmaker

from .config import Settings
from .db import Job, utcnow
from .processing import WORKER_ID, claim_next_job, process_job, requeue_stale_jobs
from .security import SecretBox

log = logging.getLogger(__name__)
HEARTBEAT_SECONDS = 60


class WorkerPool:
    def __init__(self, settings: Settings, maker: sessionmaker[Any], box: SecretBox, engine: Any = None) -> None:
        self.settings, self.maker, self.box, self.engine = settings, maker, box, engine
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []

    def start(self) -> None:
        with self.maker() as db:
            n = requeue_stale_jobs(db)
            if n:
                log.info("re-queued %d interrupted jobs", n)
        for i in range(max(1, self.settings.workers)):
            t = threading.Thread(target=self._loop, args=(f"{WORKER_ID}:{i}",), name=f"ip-worker-{i}", daemon=True)
            t.start()
            self._threads.append(t)

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        for t in self._threads:
            t.join(timeout)

    def _heartbeat(self, job_id: int, done: threading.Event) -> None:
        while not done.wait(HEARTBEAT_SECONDS):
            try:
                with self.maker() as db:
                    db.execute(
                        update(Job).where(Job.id == job_id, Job.state == "running").values(heartbeat_at=utcnow())
                    )
                    db.commit()
            except Exception:  # a missed heartbeat only risks a harmless re-run
                log.warning("heartbeat failed for job %s", job_id, exc_info=True)

    def _loop(self, worker_id: str) -> None:
        while not self._stop.is_set():
            try:
                with self.maker() as db:
                    job = claim_next_job(db, worker_id)
                    if job is None:
                        self._stop.wait(self.settings.worker_poll_seconds)
                        continue
                    done = threading.Event()
                    hb = threading.Thread(target=self._heartbeat, args=(job.id, done), daemon=True)
                    hb.start()
                    try:
                        process_job(db, job, self.settings, self.engine, self.box)
                    finally:
                        done.set()
            except Exception:  # never let the worker thread die
                log.exception("worker loop error")
                self._stop.wait(5)
