"""Mark word speaker assignments the person corrected by hand."""

import sqlalchemy as sa

from alembic import op

revision = "031_word_speaker_corrections"
down_revision = "030_job_messages"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "word_speaker_assignments",
        sa.Column("corrected", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    op.drop_column("word_speaker_assignments", "corrected")
