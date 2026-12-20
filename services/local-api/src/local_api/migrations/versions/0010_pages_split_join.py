"""pages of a file split or joined by a reviewer

Revision ID: 0010
Revises: 0009
Create Date: 2026-12-20 15:30:00.000000
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("documents", schema=None) as batch_op:
        batch_op.add_column(sa.Column("pages_fixed", sa.Boolean(), server_default=sa.false(), nullable=False))
        batch_op.add_column(sa.Column("file_id", sa.String(length=32), nullable=True))
        batch_op.create_index("ix_documents_file", ["file_id"], unique=False)


def downgrade() -> None:
    with op.batch_alter_table("documents", schema=None) as batch_op:
        batch_op.drop_index("ix_documents_file")
        batch_op.drop_column("file_id")
        batch_op.drop_column("pages_fixed")
