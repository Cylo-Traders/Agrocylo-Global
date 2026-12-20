-- AlterTable
ALTER TABLE "equipment_rentals" ADD COLUMN     "deposit_decision_by" TEXT,
ADD COLUMN     "deposit_decision_reason" TEXT,
ADD COLUMN     "deposit_error" TEXT,
ADD COLUMN     "deposit_escrow_order_id" TEXT,
ADD COLUMN     "deposit_settled_at" TIMESTAMP(3),
ADD COLUMN     "deposit_status" TEXT NOT NULL DEFAULT 'HELD',
ADD COLUMN     "deposit_tx_hash" TEXT;

-- CreateTable
CREATE TABLE "equipment_deposit_settlements" (
    "id" TEXT NOT NULL,
    "rental_id" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "recipient_wallet" TEXT NOT NULL,
    "authorized_by" TEXT NOT NULL,
    "reason" TEXT,
    "escrow_order_id" TEXT,
    "tx_hash" TEXT,
    "error_message" TEXT,
    "settled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "equipment_deposit_settlements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "equipment_deposit_settlements_idempotency_key_key" ON "equipment_deposit_settlements"("idempotency_key");

-- CreateIndex
CREATE INDEX "equipment_deposit_settlements_rental_id_idx" ON "equipment_deposit_settlements"("rental_id");

-- CreateIndex
CREATE INDEX "equipment_deposit_settlements_rental_id_status_idx" ON "equipment_deposit_settlements"("rental_id", "status");

-- CreateIndex
CREATE INDEX "equipment_deposit_settlements_tx_hash_idx" ON "equipment_deposit_settlements"("tx_hash");

-- CreateIndex
CREATE INDEX "equipment_rentals_deposit_status_idx" ON "equipment_rentals"("deposit_status");

-- AddForeignKey
ALTER TABLE "equipment_deposit_settlements" ADD CONSTRAINT "equipment_deposit_settlements_rental_id_fkey" FOREIGN KEY ("rental_id") REFERENCES "equipment_rentals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
