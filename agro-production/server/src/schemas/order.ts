import { z } from 'zod';
import {
  paginationQuery,
  positiveInt128,
  stellarAddress,
  uuidParam,
} from './common.js';

export const CreateOrderSchema = z.object({
  buyerAddress: stellarAddress,
  campaignId: uuidParam,
  amount: positiveInt128,
  transactionHash: z.string().min(1, 'Transaction hash is required'),
});

export const ConfirmOrderSchema = z.object({
  buyerAddress: stellarAddress,
});

export const OrderIdParamSchema = z.object({
  id: uuidParam,
});

const CursorPayloadSchema = z.object({
  createdAt: z.string().datetime(),
  id: uuidParam,
});

export type OrderCursor = { createdAt: Date; id: string };

export function encodeOrderCursor({ createdAt, id }: OrderCursor): string {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
  ).toString('base64url');
}

const orderCursor = z
  .string()
  .max(200)
  .transform((value, ctx): OrderCursor => {
    try {
      const { createdAt, id } = CursorPayloadSchema.parse(
        JSON.parse(Buffer.from(value, 'base64url').toString('utf8')),
      );
      return { createdAt: new Date(createdAt), id };
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
      return z.NEVER;
    }
  });

export const ListOrdersQuerySchema = z
  .object({
    buyerAddress: stellarAddress.optional(),
    farmerAddress: stellarAddress.optional(),
    limit: paginationQuery.limit,
    cursor: orderCursor.optional(),
  })
  .refine((q) => Boolean(q.buyerAddress ?? q.farmerAddress), {
    message: 'buyerAddress or farmerAddress query param is required',
    path: ['buyerAddress'],
  });

export type CreateOrderInput = z.infer<typeof CreateOrderSchema>;
export type ConfirmOrderInput = z.infer<typeof ConfirmOrderSchema>;
export type ListOrdersQuery = z.infer<typeof ListOrdersQuerySchema>;
