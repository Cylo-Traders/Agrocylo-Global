import { Router, type Response } from 'express';
import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import {
  jsonValidated,
  validateBody,
  validateParams,
  validateQuery,
  validateResponse,
} from '../middleware/validate.js';
import { problemDetail } from '../middleware/errors.js';
import { writeLimiter } from '../middleware/rateLimit.js';
import { requireWallet, type WalletRequest } from '../middleware/walletAuth.js';
import {
  CreateOrderSchema,
  ListOrdersQuerySchema,
  encodeOrderCursor,
  OrderIdParamSchema,
  type CreateOrderInput,
  type ListOrdersQuery,
} from '../schemas/order.js';
import { OrderPageSchema, OrderSchema } from '../schemas/responses.js';
import {
  requireIdempotencyKey,
  getCachedResponse,
  getIdempotencyKey,
  setCachedResponse,
  reserveIdempotencyKey,
  releaseIdempotencyKey,
  isBodyMismatch,
} from '../middleware/idempotency.js';
import logger from '../config/logger.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const router = Router();

// GET /orders?buyerAddress=... or ?farmerAddress=...[&limit=20&cursor=...]
router.get(
  '/orders',
  requireWallet,
  validateQuery(ListOrdersQuerySchema),
  validateResponse(OrderPageSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { buyerAddress, farmerAddress, limit, cursor } =
      req.query as unknown as ListOrdersQuery;

    // Every address supplied must be the session wallet.
    if (
      [buyerAddress, farmerAddress].some(
        (address) => address !== undefined && address !== walletAddress,
      )
    ) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        "Cannot view another wallet's orders",
      );
      return;
    }

    // Keyset pagination: id breaks ties between equal createdAt values, and the
    // wallet scope is applied to every page regardless of the cursor contents.
    const rows = await prisma.order.findMany({
      where: {
        ...(buyerAddress
          ? { buyerAddress: walletAddress }
          : { campaign: { farmerAddress: walletAddress } }),
        ...(cursor && {
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: {
        campaign: {
          select: {
            farmerAddress: true,
            tokenAddress: true,
            onChainId: true,
          },
        },
      },
    });

    const items = rows.slice(0, limit);
    const nextCursor =
      rows.length > limit ? encodeOrderCursor(items[items.length - 1]) : null;
    jsonValidated(res, OrderPageSchema, 200, { items, nextCursor });
  }),
);

// POST /orders — requires authenticated session; buyerAddress derived from session
router.post(
  '/orders',
  requireWallet,
  requireIdempotencyKey,
  writeLimiter,
  validateBody(CreateOrderSchema.omit({ buyerAddress: true })),
  validateResponse(OrderSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    try {
      const buyerAddress = req.walletAddress!;
      const idempotencyKey = getIdempotencyKey(req);
      const { campaignId, amount } = req.body as Omit<
        CreateOrderInput,
        'buyerAddress'
      >;

      // Namespace the idempotency key by route and authenticated wallet so a
      // second wallet reusing another wallet's key never receives the first
      // wallet's cached response, and keys cannot collide across routes.
      const scopedKey = `orders:${buyerAddress}:${idempotencyKey}`;

      const cached = await getCachedResponse(scopedKey);
      if (cached) {
        if (isBodyMismatch(cached, req.body)) {
          problemDetail(res, req, 409, 'Idempotency Conflict', 'Idempotency key was already used with a different request');
          return;
        }
        res.status(cached.status).json(cached.body);
        return;
      }

      if (!(await reserveIdempotencyKey(scopedKey))) {
        for (let attempt = 0; attempt < 20; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          const replay = await getCachedResponse(scopedKey);
          if (replay) {
            if (isBodyMismatch(replay, req.body)) {
              problemDetail(res, req, 409, 'Idempotency Conflict', 'Idempotency key was already used with a different request');
              return;
            }
            res.status(replay.status).json(replay.body);
            return;
          }
        }
        problemDetail(res, req, 409, 'Idempotency In Progress', 'A request with this idempotency key is still being processed');
        return;
      }

      const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
      });
      if (!campaign) {
        problemDetail(
          res,
          req,
          404,
          'Campaign Not Found',
          `No campaign with id ${campaignId}`,
        );
        await releaseIdempotencyKey(scopedKey);
        return;
      }
      if (
        campaign.status !== 'HARVESTED' &&
        campaign.status !== 'IN_PRODUCTION'
      ) {
        problemDetail(
          res,
          req,
          409,
          'Campaign Not Accepting Orders',
          `Campaign status is ${campaign.status}`,
        );
        await releaseIdempotencyKey(scopedKey);
        return;
      }

      await prisma.user.upsert({
        where: { walletAddress: buyerAddress },
        create: { walletAddress: buyerAddress, role: 'BUYER' },
        update: {},
      });

      // Use a client-generated unique placeholder so consecutive intents do not
      // collide on the @unique onChainId index. The indexer reconciles this row
      // by replacing the placeholder with the real on-chain id.
      const intentId = `intent:${randomUUID()}`;

      const order = await prisma.$transaction(async (tx) => {
        const created = await tx.order.create({
          data: {
            onChainId: intentId,
            campaignId: campaign.id,
            buyerAddress,
            amount,
            ledger: 0,
            txHash: null,
          },
        });
        await tx.transaction.create({
          data: {
            campaignId: campaign.id,
            eventType: 'order.created_intent',
            payload: { idempotencyKey, intent: true, intentId },
            ledger: 0,
            // Negative indexes are reserved for off-chain intents; chain events
            // use non-negative indexes from their ledger.
            eventIndex: -randomInt(1, 2_147_483_647),
            txHash: null,
          },
        });
        return created;
      });

      const response = order;
      await setCachedResponse(scopedKey, 201, response, req.body);
      await releaseIdempotencyKey(scopedKey);
      jsonValidated(res, OrderSchema, 201, response);
    } catch (error) {
      const buyerAddress = req.walletAddress;
      const idempotencyKey = getIdempotencyKey(req);
      if (buyerAddress && idempotencyKey) {
        await releaseIdempotencyKey(`orders:${buyerAddress}:${idempotencyKey}`);
      }
      logger.error('[POST /orders] Failed to create order', { error });
      problemDetail(
        res,
        req,
        500,
        'Internal Server Error',
        'Failed to create order',
      );
    }
  }),
);

// GET /orders/:id
router.get(
  '/orders/:id',
  requireWallet,
  validateParams(OrderIdParamSchema),
  validateResponse(OrderSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
    });
    if (!order) {
      problemDetail(
        res,
        req,
        404,
        'Order Not Found',
        `No order with id ${req.params.id}`,
      );
      return;
    }
    if (order.buyerAddress !== walletAddress) {
      problemDetail(res, req, 403, 'Forbidden', 'Not the buyer for this order');
      return;
    }
    jsonValidated(res, OrderSchema, 200, order);
  }),
);

// PUT /orders/:id — associate a submitted transaction with its order intent
router.put(
  '/orders/:id',
  requireWallet,
  writeLimiter,
  validateParams(OrderIdParamSchema),
  validateBody(z.object({ txHash: z.string() })),
  validateResponse(OrderSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
    });
    if (!order) {
      problemDetail(
        res,
        req,
        404,
        'Order Not Found',
        `No order with id ${req.params.id}`,
      );
      return;
    }
    if (order.buyerAddress !== walletAddress) {
      problemDetail(res, req, 403, 'Forbidden', 'Not the buyer for this order');
      return;
    }

    const txHash = (req.body as { txHash: string }).txHash;
    const updated = await prisma.$transaction(async (tx) => {
      const intentTransactions = await tx.transaction.findMany({
        where: {
          campaignId: order.campaignId,
          eventType: 'order.created_intent',
          txHash: null,
        },
        select: { id: true, payload: true },
      });
      for (const intentTransaction of intentTransactions) {
        const payload = intentTransaction.payload;
        if (
          payload &&
          typeof payload === 'object' &&
          'intentId' in payload &&
          payload.intentId === order.onChainId
        ) {
          await tx.transaction.update({
            where: { id: intentTransaction.id },
            data: { txHash },
          });
        }
      }

      const indexedOrder = await tx.order.findFirst({
        where: {
          txHash,
          onChainId: { not: order.onChainId },
        },
      });
      if (indexedOrder && order.onChainId.startsWith('intent:')) {
        await tx.order.delete({ where: { id: order.id } });
        return indexedOrder;
      }

      return tx.order.update({
        where: { id: order.id },
        data: { txHash },
      });
    });

    jsonValidated(res, OrderSchema, 200, updated);
  }),
);

// PATCH /orders/:id/confirm
// PATCH /orders/:id/confirm — requires authenticated session; buyerAddress derived from session
router.patch(
  '/orders/:id/confirm',
  requireWallet,
  writeLimiter,
  validateParams(OrderIdParamSchema),
  validateBody(z.object({ txHash: z.string() })),
  validateResponse(OrderSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;

    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
    });
    if (!order) {
      problemDetail(
        res,
        req,
        404,
        'Order Not Found',
        `No order with id ${req.params.id}`,
      );
      return;
    }
    if (order.buyerAddress !== walletAddress) {
      problemDetail(res, req, 403, 'Forbidden', 'Not the buyer for this order');
      return;
    }
    if (order.status === 'CONFIRMED') {
      jsonValidated(res, OrderSchema, 200, order);
      return;
    }
    if (order.status !== 'PENDING') {
      problemDetail(
        res,
        req,
        409,
        'Order Already Confirmed',
        'Order is not pending',
      );
      return;
    }

    const txHash = (req.body as { txHash: string }).txHash;
    const indexedConfirmation = await prisma.transaction.findFirst({
      where: { eventType: 'order.confirmed', txHash },
      select: { payload: true },
    });
    const payload = indexedConfirmation?.payload;
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('orderId' in payload) ||
      payload.orderId !== order.onChainId
    ) {
      problemDetail(
        res,
        req,
        409,
        'Confirmation Not Indexed',
        'The successful on-chain confirmation is not indexed yet. Refresh the order after the indexer catches up.',
      );
      return;
    }

    const updated = await prisma.order.update({
      where: { id: order.id },
      data: {
        status: 'CONFIRMED',
        txHash,
      },
    });

    jsonValidated(res, OrderSchema, 200, updated);
  }),
);

export default router;
