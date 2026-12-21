"""how each past bill was booked, and the booking settings a person chose on purpose

Revision ID: 0011
Revises: 0010
Create Date: 2026-12-21 12:00:00.000000
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("tally_bills", schema=None) as batch_op:
        batch_op.add_column(sa.Column("habit", sa.JSON(), nullable=True))
    with op.batch_alter_table("companies", schema=None) as batch_op:
        batch_op.add_column(sa.Column("decided", sa.JSON(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("companies", schema=None) as batch_op:
        batch_op.drop_column("decided")
    with op.batch_alter_table("tally_bills", schema=None) as batch_op:
        batch_op.drop_column("habit")
