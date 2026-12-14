"""company_members: who may see each client company

Revision ID: 0007
Revises: 0006
Create Date: 2026-12-14 11:20:00.000000
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "company_members",
        sa.Column("company_id", sa.String(length=32), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=False),
        sa.Column("added_by", sa.String(length=32), nullable=True),
        sa.Column("added_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["company_id"], ["companies.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("company_id", "user_id"),
    )
    with op.batch_alter_table("company_members", schema=None) as batch_op:
        batch_op.create_index("ix_company_members_user", ["user_id"], unique=False)
    # Until now everyone saw every company. Keep it that way for the people and companies already there, so nobody
    # loses their work on upgrading; a Firm Admin then narrows it down. Firm Admins see everything without a row.
    op.execute(
        "INSERT INTO company_members (company_id, user_id, added_by, added_at)"
        " SELECT c.id, u.id, NULL, CURRENT_TIMESTAMP FROM companies c CROSS JOIN users u"
        " WHERE u.role <> 'firm_admin' AND u.deleted_at IS NULL"
    )


def downgrade() -> None:
    with op.batch_alter_table("company_members", schema=None) as batch_op:
        batch_op.drop_index("ix_company_members_user")
    op.drop_table("company_members")
