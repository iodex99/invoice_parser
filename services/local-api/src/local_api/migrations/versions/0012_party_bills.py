"""a party's past bills are looked up for every bill in review

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-25 12:00:00.000000
"""

from __future__ import annotations

from alembic import op

revision = "0012"
down_revision = "0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index("ix_tally_bills_party", "tally_bills", ["company_id", "category", "party", "gstin"])


def downgrade() -> None:
    op.drop_index("ix_tally_bills_party", table_name="tally_bills")
