# Contract Events Standardization

This document outlines the standard observability infrastructure for all smart contract events.
VERY important for: indexers, notifications, analytics, and dashboards.

## Off-Chain Schema

We utilize PostgreSQL indexing, event consumers, websocket notifications, and reconciliation strategies. Ensure all payloads map to off-chain PostgreSQL types (e.g., `i128` to `NUMERIC`, `u64` to `BIGINT`).

## Events Catalog

Every event must include these fields: `escrow_id`, `buyer`, `farmer`, `amount`, `token`.

### `escrow_created`
* **Emitted When:** Buyer creates escrow.
* **Payload:**
```json
{
  "escrow_id": "u64",
  "buyer": "Address",
  "farmer": "Address",
  "amount": "i128",
  "token": "Address"
}
```
* **Indexing strategy:** Insert into `escrow_orders` table.

### `escrow_delivered`
* **Emitted When:** Farmer marks order as delivered.
* **Payload:** `(order_id, farmer, buyer, timestamp)`
* **Indexing strategy:** Update `escrow_orders` status to `Delivered`.

### `escrow_confirmed`
* **Emitted When:** Buyer confirms receipt and releases funds.
* **Payload:** `(order_id, buyer, farmer)`
* **Indexing strategy:** Update status to `Completed`.

### `escrow_refunded`
* **Emitted When:** Expired order is refunded.
* **Payload:** `(order_id, buyer)`
* **Indexing strategy:** Update status to `Refunded`.

### `escrow_disputed`
* **Emitted When:** Buyer or farmer opens a dispute.
* **Payload:** `(order_id, opened_by, buyer, farmer)`
* **Indexing strategy:** Insert into `disputes` table, update `escrow_orders` status to `Disputed`.

### `escrow_resolved`
* **Emitted When:** Admin resolves a dispute.
* **Payload:** `(order_id, resolution_type, buyer, farmer)`
* **Indexing strategy:** Update `disputes` table and `escrow_orders` table appropriately.

## Governance Events

Governance events use topic `("governnc", <action>)` and include a leading
`schema_version: u32` in every payload so off-chain consumers can version-gate
their decoders without inspecting the topic alone.

### `governnc::wt_set`
* **Emitted When:** `set_voter_weight` completes successfully.
* **Payload:** `(schema_version, voter, old_weight, new_weight, new_total_weight)`
* **Field types:** `schema_version: u32`, `voter: Address`, `old_weight: u64`, `new_weight: u64`, `new_total_weight: u64`
* **Indexing strategy:** Upsert voter weight in `governance_voter_weights`; track `total_weight` on the governance row.

### `governnc::grd_set`
* **Emitted When:** `set_guardian` completes (via `execute_self_action` for a self-targeted proposal).
* **Payload:** `(schema_version, new_guardian)`
* **Field types:** `schema_version: u32`, `new_guardian: Address`
* **Indexing strategy:** Update `guardian` on the governance contract row.

### `governnc::migrated`
* **Emitted When:** `migrate` completes (via `execute_self_action` for a self-targeted proposal).
* **Payload:** `(schema_version, old_version, new_version)`
* **Field types:** `schema_version: u32`, `old_version: u32`, `new_version: u32`
* **Indexing strategy:** Update `schema_version` on the governance contract row; record migration history.
