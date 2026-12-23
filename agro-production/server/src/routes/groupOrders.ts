/**
 * Issue #1257: the production client's `/group-orders` page already
 * calls `GET /api/group-orders` and `POST /api/group-orders/:id/join`,
 * but neither route existed on the server. This module implements the
 * promised surface:
 *
 * - `GET /group-orders` lists currently-open group orders, newest
 *   first. The endpoint is public (the client's list page does not
 *   authenticate the read), with a bounded page size.
 * - `POST /group-orders/:id/join` adds the authenticated wallet to a
 *   group order. The server advances `currentQuantity` atomically and
 *   marks the order `COMPLETED` once the target is hit.
 *
 * Concurrency fix (Issue #1559): the previous implementation read
 * `currentQuantity`, computed `currentQuantity + 1`, and wrote that
 * absolute value back. Two distinct wallets racing on the same order
 * could both read the same old quantity and each overwrite the other's
 * update, so the stored quantity could advance only once even though
 * two participants were recorded. The fix replaces the read-then-write
 * with a database-atomic `{ increment: 1 }` guarded by an
 * `{ status: 'OPEN' }` condition. Because PostgreSQL serialises the
 * increment on the row lock, concurrent joins always produce a final
 * quantity equal to the number of distinct participants, the target
 * cannot be exceeded (the status flip to COMPLETED is derived from the
 * post-increment value returned by `update`), and the order
 * transitions to COMPLETED exactly once.
 *
 * Same-wallet retries remain idempotent via the unique index on
 * (groupOrderId, participantAddress), which collapses a duplicate
 * participant row into a P2002 that the route translates to a
 * pass-through 200 with `joined: false`.
 *
 * After a successful join the server emits a versioned
 * `group_order.updated` WebSocket event with the new quantity so the
 * live progress bar on the list page updates without a refetch.
 *
 * Issue #1555: `GET /group-orders` capped at `LIST_LIMIT` (100) rows
 * with no way for a caller to see further open orders once there were
 * more than that. The endpoint now accepts the same cursor/limit
 * pagination convention already used by
 * `GET /conversations/:id/messages` (a row-id cursor combined with a
 * `createdAt` comparison) and returns `{ orders, nextCursor }` instead
 * of a bare array, so a caller can keep requesting
 * `?cursor=<nextCursor>` until `nextCursor` is absent to walk the full
 * open-orders list.
 */

import { Router, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import {
  jsonValidated,
  validateParams,
  validateQuery,
  validateResponse,
} from '../middleware/validate.js';
import { problemDetail } from '../middleware/errors.js';
import { writeLimiter } from '../middleware/rateLimit.js';
import { requireWallet, type WalletRequest } from '../middleware/walletAuth.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { broadcast } from '../services/wsServer.js';
import {
  JoinGroupOrderParamsSchema,
  JoinGroupOrderResponseSchema,
  ListGroupOrdersQuerySchema,
  ListGroupOrdersResponseSchema,
} from '../schemas/groupOrder.js';

const router = Router();

class OpenOrderRaceLostError extends Error {}

// GET /group-orders — list open group orders, paginated
router.get(
  '/group-orders',
  validateQuery(ListGroupOrdersQuerySchema),
  validateResponse(ListGroupOrdersResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const { cursor, limit } = req.query as unknown as {
      cursor?: string;
      limit: number;
    };

    const now = new Date();
    const where: Prisma.GroupOrderWhereInput = {
      status: 'OPEN',
      expiresAt: { gt: now },
    };

    if (cursor) {
      const cursorOrder = await prisma.groupOrder.findUnique({
        where: { id: cursor },
      });
      if (
        !cursorOrder ||
        cursorOrder.status !== 'OPEN' ||
        new Date(cursorOrder.expiresAt) <= now
      ) {
        problemDetail(
          res,
          req,
          400,
          'Invalid Cursor',
          'The cursor is unknown or refers to an order that is no longer open',
        );
        return;
      }
      where.AND = [
        {
          OR: [
            { createdAt: { lt: cursorOrder.createdAt } },
            {
              createdAt: cursorOrder.createdAt,
              id: { lt: cursor },
            },
          ],
        },
      ];
    }

    const orders = await prisma.groupOrder.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    let nextCursor: string | undefined;
    if (orders.length > limit) {
      nextCursor = orders[limit - 1]?.id;
      orders.length = limit;
    }

    jsonValidated(res, ListGroupOrdersResponseSchema, 200, {
      orders,
      nextCursor,
    });
  }),
);

// POST /group-orders/:id/join — authenticated, idempotent join
router.post(
  '/group-orders/:id/join',
  requireWallet,
  writeLimiter,
  validateParams(JoinGroupOrderParamsSchema),
  validateResponse(JoinGroupOrderResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id } = req.params;

    try {
      const result = await prisma.$transaction(async (tx) => {
        const order = await tx.groupOrder.findUnique({ where: { id } });
        if (!order) {
          return { kind: 'not-found' as const };
        }

        const existingParticipant =
          await tx.groupOrderParticipant.findUnique({
            where: {
              groupOrderId_participantAddress: {
                groupOrderId: id,
                participantAddress: walletAddress,
              },
            },
          });
        if (existingParticipant) {
          return { kind: 'already-joined' as const, order };
        }

        if (order.status !== 'OPEN') {
          return { kind: 'closed' as const, order };
        }
        if (new Date(order.expiresAt) <= new Date()) {
          // Expired orders stay "OPEN" until a sweep moves them;
          // treat them as closed for the join path.
          return { kind: 'expired' as const, order };
        }

        await tx.groupOrderParticipant.create({
          data: {
            groupOrderId: id,
            participantAddress: walletAddress,
            quantity: 1,
          },
        });

        const incremented = await tx.groupOrder.updateMany({
          where: { id, status: 'OPEN' },
          data: {
            currentQuantity: { increment: 1 },
          },
        });
        if (incremented.count === 0) {
          throw new OpenOrderRaceLostError();
        }

        const updated = await tx.groupOrder.findUnique({ where: { id } });
        if (!updated || updated.status !== 'OPEN') {
          throw new OpenOrderRaceLostError();
        }
        const nextStatus =
          updated.currentQuantity >= updated.targetQuantity
            ? 'COMPLETED'
            : 'OPEN';

        if (nextStatus === 'COMPLETED') {
          const completion = await tx.groupOrder.updateMany({
            where: { id, status: 'OPEN' },
            data: { status: 'COMPLETED' },
          });
          if (completion.count === 0) {
            throw new OpenOrderRaceLostError();
          }
          const completed = await tx.groupOrder.findUnique({ where: { id } });
          if (!completed) {
            throw new OpenOrderRaceLostError();
          }
          return { kind: 'joined' as const, order: completed };
        }

        return { kind: 'joined' as const, order: updated };
      });

      if (result.kind === 'not-found') {
        problemDetail(
          res,
          req,
          404,
          'Group Order Not Found',
          `No group order with id ${id}`,
        );
        return;
      }
      if (result.kind === 'closed' || result.kind === 'expired') {
        problemDetail(
          res,
          req,
          409,
          'Conflict',
          result.kind === 'expired'
            ? 'This group order has expired'
            : 'This group order is no longer open',
        );
        return;
      }
      if (result.kind === 'already-joined') {
        jsonValidated(res, JoinGroupOrderResponseSchema, 200, {
          ...result.order,
          joined: false,
        });
        return;
      }

      // Successful join: emit the versioned WS event so the live
      // progress bar on the list page updates for every connected
      // client.
      // Issue #1598: carry targetQuantity and status so other viewers can
      // reflect completion (and drop the join action) without a refetch.
      broadcast('group_order.updated', {
        orderId: result.order.id,
        currentQuantity: result.order.currentQuantity,
        targetQuantity: result.order.targetQuantity,
        status: result.order.status,
      });

      jsonValidated(res, JoinGroupOrderResponseSchema, 200, {
        ...result.order,
        joined: true,
      });
    } catch (error) {
      if (error instanceof OpenOrderRaceLostError) {
        const current = await prisma.groupOrder.findUnique({ where: { id } });
        if (!current) {
          problemDetail(
            res,
            req,
            404,
            'Group Order Not Found',
            `No group order with id ${id}`,
          );
          return;
        }
        problemDetail(
          res,
          req,
          409,
          'Conflict',
          'This group order is no longer open',
        );
        return;
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // Duplicate join by the same wallet. Return the current state
        // with joined=false so the client sees the request succeeded
        // and does not retry.
        const current = await prisma.groupOrder.findUnique({ where: { id } });
        if (!current) {
          problemDetail(
            res,
            req,
            404,
            'Group Order Not Found',
            `No group order with id ${id}`,
          );
          return;
        }
        jsonValidated(res, JoinGroupOrderResponseSchema, 200, {
          ...current,
          joined: false,
        });
        return;
      }
      throw error;
    }
  }),
);

export default router;
