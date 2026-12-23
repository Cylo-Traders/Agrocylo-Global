import { z } from 'zod';
import { uuidParam } from './common.js';

/**
 * Issue #1257: schemas for the Group Orders endpoints.
 *
 * - `GroupOrderSchema` is the public response shape rendered by the
 *   production client's `/group-orders` page. `pricePerUnit` is an
 *   integer string to match the Order.amount pattern used elsewhere
 *   in the API; `currentQuantity` and `targetQuantity` are integers.
 * - `JoinGroupOrderParamsSchema` validates the `:id` path segment of
 *   `POST /group-orders/:id/join` as a UUID so a malformed id is
 *   rejected before touching the database.
 */

export const GroupOrderStatusSchema = z.enum(['OPEN', 'EXPIRED', 'COMPLETED']);

export const GroupOrderSchema = z.object({
  id: z.string().uuid(),
  productName: z.string().min(1),
  pricePerUnit: z.string().min(1),
  targetQuantity: z.number().int().positive(),
  currentQuantity: z.number().int().nonnegative(),
  expiresAt: z.string().datetime(),
  status: GroupOrderStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const JoinGroupOrderParamsSchema = z.object({
  id: uuidParam,
});

export const JoinGroupOrderResponseSchema = GroupOrderSchema.extend({
  joined: z.boolean(),
});

/**
 * Issue #1555: `GET /group-orders` previously always returned only the
 * first `LIST_LIMIT` (100) open orders with no way to see further ones.
 * This adds cursor-based pagination mirroring the convention already
 * used by `GET /conversations/:id/messages` (a message/row id cursor
 * paired with a `createdAt` comparison, plus a `limit`).
 */
export const ListGroupOrdersQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});

export const ListGroupOrdersResponseSchema = z.object({
  orders: z.array(GroupOrderSchema),
  nextCursor: z.string().uuid().optional(),
});

export type GroupOrder = z.infer<typeof GroupOrderSchema>;
export type JoinGroupOrderResponse = z.infer<typeof JoinGroupOrderResponseSchema>;
export type ListGroupOrdersQuery = z.infer<typeof ListGroupOrdersQuerySchema>;
export type ListGroupOrdersResponse = z.infer<typeof ListGroupOrdersResponseSchema>;
