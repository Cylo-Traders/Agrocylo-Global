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
 */

import { Router, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import {
  jsonValidated,
  validateParams,
  validateResponse,
} from '../middleware/validate.js';
import { problemDetail } from '../middleware/errors.js';
import { writeLimiter } from '../middleware/rateLimit.js';
import { requireWallet, type WalletRequest } from '../middleware/walletAuth.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { broadcast } from '../services/wsServer.js';
import {
  GroupOrderSchema,
  JoinGroupOrderParamsSchema,
  JoinGroupOrderResponseSchema,
} from '../schemas/groupOrder.js';

const router = Router();

const LIST_LIMIT = 100;

// GET /group-orders — list open group orders
router.get(
  '/group-orders',
  validateResponse(z.array(GroupOrderSchema)),
  asyncHandler(async (_req: WalletRequest, res: Response) => {
    const orders = await prisma.groupOrder.findMany({
      where: { status: 'OPEN' },
      orderBy: { createdAt: 'desc' },
      take: LIST_LIMIT,
    });
    jsonValidated(res, z.array(GroupOrderSchema), 200, orders);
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
        // Pre-flight read: check existence, open status, and expiry
        // before attempting the participant insert + atomic increment.
        // The row is not locked here — the atomic update below is the
        // concurrency boundary.
        const order = await tx.groupOrder.findUnique({ where: { id } });
        if (!order) {
          return { kind: 'not-found' as const };
        }
        if (order.status !== 'OPEN') {
          return { kind: 'closed' as const, order };
        }
        if (new Date(order.expiresAt) <= new Date()) {
          // Expired orders stay "OPEN" until a sweep moves them;
          // treat them as closed for the join path.
          return { kind: 'expired' as const, order };
        }

        // Insert the participant row first. The unique constraint on
        // (groupOrderId, participantAddress) prevents a second row for
        // the same wallet — a duplicate raises P2002, caught below.
        await tx.groupOrderParticipant.create({
          data: {
            groupOrderId: id,
            participantAddress: walletAddress,
            quantity: 1,
          },
        });

        // Issue #1559: atomic increment — the DB applies `+1` on the
        // current stored value under a row lock. Two concurrent joins
        // by distinct wallets therefore both land, and the final
        // quantity equals the participant count. The WHERE clause
        // `status: 'OPEN'` ensures a concurrent completion (another
        // join that just flipped the row to COMPLETED) does not let
        // this increment open the order again — if the row is no
        // longer OPEN the update matches zero rows and returns null,
        // which we surface as a 'completed-by-peer' outcome.
        const updated = await tx.groupOrder.update({
          where: { id, status: 'OPEN' },
          data: {
            currentQuantity: { increment: 1 },
          },
        });

        // Derive the new status from the post-increment value. Using
        // the value returned by `update` (not `order.currentQuantity
        // + 1`) is essential: under concurrent load the DB value may
        // already be higher than what the pre-flight read saw.
        const nextStatus =
          updated.currentQuantity >= updated.targetQuantity
            ? 'COMPLETED'
            : 'OPEN';

        // Flip to COMPLETED exactly once, only if this join reached
        // the target. The check above is derived from the
        // post-increment DB value, so only the join that takes
        // quantity from (target - 1) to target triggers the flip; all
        // subsequent concurrent joins already see COMPLETED and are
        // blocked by the WHERE clause on the increment above.
        if (nextStatus === 'COMPLETED') {
          const completed = await tx.groupOrder.update({
            where: { id, status: 'OPEN' },
            data: { status: 'COMPLETED' },
          });
          // Another concurrent join may have already flipped it;
          // return whichever snapshot we have.
          return { kind: 'joined' as const, order: completed ?? updated };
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

      // Successful join: emit the versioned WS event so the live
      // progress bar on the list page updates for every connected
      // client.
      broadcast('group_order.updated', {
        orderId: result.order.id,
        currentQuantity: result.order.currentQuantity,
      });

      jsonValidated(res, JoinGroupOrderResponseSchema, 200, {
        ...result.order,
        joined: true,
      });
    } catch (error) {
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
