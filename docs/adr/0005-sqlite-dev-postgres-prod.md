# ADR 0005: SQLite for development and single PCs, PostgreSQL for multi-user servers

Status: Accepted (2026-12-07)

## Context

Multi-user RDP servers need concurrency; small single-PC installs want zero setup.

## Decision

SQLAlchemy 2 models with Alembic migrations, tested against the models. SQLite uses WAL mode. The job queue
claims with a conditional UPDATE, which works on both databases. Backups use the SQLite online backup API or
pg_dump.

## Consequences

+ One code path; easy development.
- PostgreSQL must be installed and secured by the firm or the installer operator.
