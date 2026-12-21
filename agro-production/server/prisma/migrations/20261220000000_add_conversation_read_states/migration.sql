-- Issue #1557: persist per-participant read position for campaign
-- conversations. `POST /conversations/:id/read` previously only bumped
-- the shared `conversations.updatedAt` column, which cannot represent
-- "farmer has read up to message X, investor has read up to message Y"
-- independently. This adds one row per (conversationId,
-- participantAddress) tracking each side's last-read message and
-- timestamp.

-- CreateTable: conversation_read_states
CREATE TABLE "conversation_read_states" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "participantAddress" TEXT NOT NULL,
    "lastReadMessageId" TEXT,
    "lastReadAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "conversation_read_states_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "conversation_read_states_conversationId_participantAddress_key"
    ON "conversation_read_states"("conversationId", "participantAddress");
CREATE INDEX "conversation_read_states_conversationId_idx"
    ON "conversation_read_states"("conversationId");

ALTER TABLE "conversation_read_states"
    ADD CONSTRAINT "conversation_read_states_conversationId_fkey"
    FOREIGN KEY ("conversationId") REFERENCES "conversations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
