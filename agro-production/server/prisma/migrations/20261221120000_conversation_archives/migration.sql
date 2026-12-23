-- Issue #1538: per-participant conversation archive
CREATE TABLE "conversation_archives" (
    "conversationId" TEXT NOT NULL,
    "walletAddress" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_archives_pkey" PRIMARY KEY ("conversationId", "walletAddress")
);

ALTER TABLE "conversation_archives" ADD CONSTRAINT "conversation_archives_conversationId_fkey"
    FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;