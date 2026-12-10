"""users: two-step sign-in required by a Firm Admin

Revision ID: 0006
Revises: 0005
Create Date: 2026-12-10 17:04:33.305774
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A plain ADD COLUMN, not a batch table copy: copying "users" would drop the table, which SQLite refuses while
    # sessions, batches and the audit log refer to it (foreign keys are on).
    op.add_column("users", sa.Column("totp_required", sa.Boolean(), server_default=sa.false(), nullable=False))


def downgrade() -> None:
    with op.batch_alter_table("users", schema=None) as batch_op:
        batch_op.drop_column("totp_required")
