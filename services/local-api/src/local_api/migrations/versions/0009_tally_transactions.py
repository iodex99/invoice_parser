"""bills already in Tally, and the ledger chosen for one bill

Revision ID: 0009
Revises: 0008
Create Date: 2026-12-19 19:38:38.112317
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "tally_bills",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("company_id", sa.String(length=32), nullable=False),
        sa.Column("category", sa.String(length=16), nullable=False),
        sa.Column("party", sa.String(length=256), nullable=False),
        sa.Column("gstin", sa.String(length=15), nullable=True),
        sa.Column("number", sa.String(length=256), nullable=True),
        sa.Column("number_key", sa.String(length=80), nullable=True),
        sa.Column("date", sa.String(length=10), nullable=False),
        sa.Column("booked_on", sa.String(length=10), nullable=False),
        sa.Column("amount", sa.String(length=40), nullable=False),
        sa.ForeignKeyConstraint(["company_id"], ["companies.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    with op.batch_alter_table("tally_bills", schema=None) as batch_op:
        batch_op.create_index("ix_tally_bills_date", ["company_id", "date"], unique=False)
        batch_op.create_index("ix_tally_bills_number", ["company_id", "number_key"], unique=False)

    with op.batch_alter_table("documents", schema=None) as batch_op:
        batch_op.add_column(sa.Column("book_ledger", sa.String(length=256), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("documents", schema=None) as batch_op:
        batch_op.drop_column("book_ledger")

    with op.batch_alter_table("tally_bills", schema=None) as batch_op:
        batch_op.drop_index("ix_tally_bills_number")
        batch_op.drop_index("ix_tally_bills_date")

    op.drop_table("tally_bills")
