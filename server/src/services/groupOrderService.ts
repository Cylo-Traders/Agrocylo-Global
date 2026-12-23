import { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import logger from '../config/logger.js';
import { ApiError } from '../http/errors.js';
import { NotificationEventType } from '../enums/notificationEventType.js';
import { NotificationService } from './notificationService.js';
import {
  confirmGroupOrderBatchOnChain,
  isValidChainTxHash,
  submitGroupOrderBatchOnChain,
} from './groupOrderChainService.js';

export interface GroupOrderContributionDto {
  id: string;
  buyerWallet: string;
  quantity: string;
  unitPrice: string;
  currency: string;
  status: string;
  orderIdOnChain: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface GroupOrderDto {
  id: string;
  productId: string;
  farmerWallet: string;
  targetQuantity: string;
  committedQuantity: string;
  currency: string;
  status: string;
  windowEndsAt: Date;
  batchTxHash: string | null;
  fulfilledAt: Date | null;
  expiredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  contributions: GroupOrderContributionDto[];
}

export interface GroupOrderIntentInput {
  productId: string;
  buyerWallet: string;
  quantity: string;
  targetQuantity?: string;
  expiresInMinutes?: number;
}

const DEFAULT_EXPIRY_MINUTES = 60;
const GROUP_ORDER_STATUSES = {
  pending: 'PENDING',
  finalizing: 'FINALIZING',
  fulfilling: 'FULFILLING',
  fulfilled: 'FULFILLED',
  expired: 'EXPIRED',
  cancelled: 'CANCELLED',
} as const;

function toDecimal(value: string): Prisma.Decimal {
  try {
    return new Prisma.Decimal(value);
  } catch {
    throw new ApiError(400, 'Bad Request', `Invalid decimal value: ${value}`);
  }
}

function toGroupOrderDto(order: {
  id: string;
  productId: string;
  farmerWallet: string;
  targetQuantity: Prisma.Decimal;
  committedQuantity: Prisma.Decimal;
  currency: string;
  status: string;
  windowEndsAt: Date;
  batchTxHash: string | null;
  fulfilledAt: Date | null;
  expiredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  contributions?: Array<{
    id: string;
    buyerWallet: string;
    quantity: Prisma.Decimal;
    unitPrice: Prisma.Decimal;
    currency: string;
    status: string;
    orderIdOnChain: string | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
}): GroupOrderDto {
  return {
    id: order.id,
    productId: order.productId,
    farmerWallet: order.farmerWallet,
    targetQuantity: order.targetQuantity.toString(),
    committedQuantity: order.committedQuantity.toString(),
    currency: order.currency,
    status: order.status,
    windowEndsAt: order.windowEndsAt,
    batchTxHash: order.batchTxHash,
    fulfilledAt: order.fulfilledAt,
    expiredAt: order.expiredAt,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    contributions: (order.contributions ?? []).map((contribution) => ({
      id: contribution.id,
      buyerWallet: contribution.buyerWallet,
      quantity: contribution.quantity.toString(),
      unitPrice: contribution.unitPrice.toString(),
      currency: contribution.currency,
      status: contribution.status,
      orderIdOnChain: contribution.orderIdOnChain,
      createdAt: contribution.createdAt,
      updatedAt: contribution.updatedAt,
    })),
  };
}

async function notifyProgress(
  groupOrderId: string,
  buyerWallet: string,
  farmerWallet: string,
  quantity: string,
  currency: string
) {
  await Promise.allSettled([
    NotificationService.notify({
      walletAddress: buyerWallet,
      type: NotificationEventType.GROUP_ORDER_PROGRESS,
      orderId: groupOrderId,
      amount: quantity,
      token: currency,
    }),
    NotificationService.notify({
      walletAddress: farmerWallet,
      type: NotificationEventType.GROUP_ORDER_PROGRESS,
      orderId: groupOrderId,
      amount: quantity,
      token: currency,
    }),
  ]);
}

function uniqueWallets(groupOrder: {
  farmerWallet: string;
  contributions: Array<{ buyerWallet: string }>;
}): string[] {
  return Array.from(
    new Set([groupOrder.farmerWallet, ...groupOrder.contributions.map((item) => item.buyerWallet)])
  );
}

function computeContributionAmount(quantity: unknown, unitPrice: unknown): string {
  const q = Number.parseFloat(String(quantity ?? '0'));
  const p = Number.parseFloat(String(unitPrice ?? '0'));
  if (!Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p <= 0) {
    return String(quantity ?? '0');
  }
  return (q * p).toFixed(7).replace(/\.?0+$/, '');
}

async function persistConfirmedContributions(
  tx: Prisma.TransactionClient,
  current: {
    id: string;
    farmerWallet: string;
    productId: string;
    contributions: Array<{
      id: string;
      buyerWallet: string;
      quantity: Prisma.Decimal | { toString(): string };
      currency: string;
      status: string;
      orderIdOnChain: string | null;
    }>;
  },
  orderIdsByContribution: Record<string, string>,
  verifiedTxHash: string | null
): Promise<string[]> {
  const orderIds: string[] = [];

  for (const contribution of current.contributions) {
    if (contribution.status === GROUP_ORDER_STATUSES.cancelled) continue;
    if (contribution.orderIdOnChain) {
      orderIds.push(contribution.orderIdOnChain);
      continue;
    }

    const orderIdOnChain = orderIdsByContribution[contribution.id];
    if (!orderIdOnChain) continue;

    const existingOrder =
      typeof tx.order?.findUnique === 'function'
        ? await tx.order.findUnique({ where: { orderIdOnChain } })
        : null;

    if (!existingOrder) {
      await tx.order.create({
        data: {
          orderIdOnChain,
          buyerAddress: contribution.buyerWallet,
          sellerAddress: current.farmerWallet,
          amount: contribution.quantity.toString(),
          token: contribution.currency,
          status: 'PENDING',
          productId: current.productId,
          txHash: verifiedTxHash,
        },
      });
    }

    orderIds.push(orderIdOnChain);

    await tx.groupOrderContribution.updateMany({
      where: { id: contribution.id, orderIdOnChain: null },
      data: {
        status: GROUP_ORDER_STATUSES.fulfilled,
        orderIdOnChain,
      },
    });
  }

  return orderIds;
}

export type GroupOrderConfirmationStatus =
  | 'confirmed'
  | 'pending_confirmation'
  | 'pending_submission'
  | 'failed';

export async function submitGroupOrderBatch(
  groupOrderId: string,
  options?: { txHash?: string; signedXdr?: string }
): Promise<{
  batchTxHash: string | null;
  orderIds: string[];
  confirmationStatus: GroupOrderConfirmationStatus;
  error?: string;
} | null> {
  const initial = await prisma.groupOrder.findUnique({
    where: { id: groupOrderId },
    include: { contributions: true },
  });
  if (!initial) return null;

  if (initial.status === GROUP_ORDER_STATUSES.fulfilled) {
    return {
      batchTxHash: initial.batchTxHash,
      orderIds: initial.contributions
        .map((c) => c.orderIdOnChain)
        .filter((id): id is string => Boolean(id)),
      confirmationStatus: 'confirmed',
    };
  }

  if (
    initial.status !== GROUP_ORDER_STATUSES.finalizing &&
    initial.status !== GROUP_ORDER_STATUSES.fulfilling
  ) {
    return null;
  }

  const candidateTxHash = options?.txHash?.trim() || initial.batchTxHash;
  let claimedLock = false;

  if (!candidateTxHash) {
    if (initial.status !== GROUP_ORDER_STATUSES.finalizing) {
      // Reclaim if fulfilling without a tx hash.
      const reclaimed = await prisma.groupOrder.updateMany({
        where: { id: groupOrderId, status: GROUP_ORDER_STATUSES.fulfilling, batchTxHash: null },
        data: { status: GROUP_ORDER_STATUSES.fulfilling },
      });
      if (reclaimed.count === 0) return null;
    } else {
      const claimed = await prisma.groupOrder.updateMany({
        where: { id: groupOrderId, status: GROUP_ORDER_STATUSES.finalizing, batchTxHash: null },
        data: { status: GROUP_ORDER_STATUSES.fulfilling },
      });
      if (claimed.count === 0) return null;
    }
    claimedLock = true;
  } else if (!isValidChainTxHash(candidateTxHash)) {
    await prisma.groupOrder.updateMany({
      where: {
        id: groupOrderId,
        status: { in: [GROUP_ORDER_STATUSES.fulfilling, GROUP_ORDER_STATUSES.finalizing] },
      },
      data: { status: GROUP_ORDER_STATUSES.finalizing, batchTxHash: null, fulfilledAt: null },
    });
    return {
      batchTxHash: null,
      orderIds: [],
      confirmationStatus: 'failed',
      error: `Non-verifiable batchTxHash "${candidateTxHash}" cleared for retry`,
    };
  }

  const current = await prisma.groupOrder.findUnique({
    where: { id: groupOrderId },
    include: { contributions: true },
  });
  if (!current) return null;

  const activeContributions = current.contributions.filter(
    (c) => c.status !== GROUP_ORDER_STATUSES.cancelled
  );
  const pendingTargets = activeContributions
    .filter((c) => !c.orderIdOnChain)
    .map((c) => ({
      contributionId: c.id,
      buyerWallet: c.buyerWallet,
      amount: computeContributionAmount(c.quantity, c.unitPrice),
      orderIdOnChain: c.orderIdOnChain,
    }));

  const chainResult = candidateTxHash
    ? await confirmGroupOrderBatchOnChain(candidateTxHash, pendingTargets)
    : await submitGroupOrderBatchOnChain({
        groupOrderId: current.id,
        farmerWallet: current.farmerWallet,
        currency: current.currency,
        contributions: pendingTargets,
        signedXdr: options?.signedXdr,
      });

  const resolvedTxHash = chainResult.txHash ?? candidateTxHash ?? null;

  if (chainResult.status === 'UNCONFIGURED' || chainResult.status === 'FAILED') {
    const partialOrderIds =
      Object.keys(chainResult.orderIdsByContribution).length > 0
        ? await prisma.$transaction((tx) =>
            persistConfirmedContributions(
              tx,
              current,
              chainResult.orderIdsByContribution,
              resolvedTxHash
            )
          )
        : [];

    if (claimedLock || candidateTxHash) {
      await prisma.groupOrder.updateMany({
        where: {
          id: current.id,
          status: { in: [GROUP_ORDER_STATUSES.fulfilling, GROUP_ORDER_STATUSES.finalizing] },
        },
        data: {
          status: GROUP_ORDER_STATUSES.finalizing,
          batchTxHash: null,
          fulfilledAt: null,
        },
      });
    }

    return {
      batchTxHash: null,
      orderIds: partialOrderIds,
      confirmationStatus: chainResult.status === 'UNCONFIGURED' ? 'pending_submission' : 'failed',
      error: chainResult.error,
    };
  }

  if (chainResult.status === 'PENDING_CONFIRMATION') {
    const partialOrderIds = await prisma.$transaction(async (tx) => {
      const saved =
        Object.keys(chainResult.orderIdsByContribution).length > 0
          ? await persistConfirmedContributions(
              tx,
              current,
              chainResult.orderIdsByContribution,
              resolvedTxHash
            )
          : [];
      await tx.groupOrder.updateMany({
        where: {
          id: current.id,
          status: { in: [GROUP_ORDER_STATUSES.finalizing, GROUP_ORDER_STATUSES.fulfilling] },
        },
        data: {
          status: GROUP_ORDER_STATUSES.fulfilling,
          batchTxHash: resolvedTxHash,
          fulfilledAt: null,
        },
      });
      return saved;
    });

    return {
      batchTxHash: resolvedTxHash,
      orderIds: partialOrderIds,
      confirmationStatus: 'pending_confirmation',
    };
  }

  // Confirmed on chain — finalize orders and mark group order fulfilled atomically.
  const orderIds = await prisma.$transaction(async (tx) => {
    const saved = await persistConfirmedContributions(
      tx,
      current,
      chainResult.orderIdsByContribution,
      resolvedTxHash
    );
    await tx.groupOrder.update({
      where: { id: current.id },
      data: {
        status: GROUP_ORDER_STATUSES.fulfilled,
        batchTxHash: resolvedTxHash,
        fulfilledAt: new Date(),
      },
    });
    return saved;
  });

  await Promise.allSettled(
    uniqueWallets(current).map((wallet) =>
      Promise.resolve(
        NotificationService.notify({
          walletAddress: wallet,
          type: NotificationEventType.GROUP_ORDER_FUNDED,
          orderId: current.id,
          amount: current.committedQuantity.toString(),
          token: current.currency,
        })
      ).catch((err) => {
        logger.warn('[GroupOrder] Failed to deliver funded notification', {
          groupOrderId: current.id,
          wallet,
          error: err instanceof Error ? err.message : String(err),
        });
      })
    )
  );

  return { batchTxHash: resolvedTxHash, orderIds, confirmationStatus: 'confirmed' };
}

export async function reconcileGroupOrderBatch(
  groupOrderId: string,
  walletAddress: string,
  options?: { txHash?: string; signedXdr?: string }
): Promise<
  GroupOrderDto & {
    confirmationStatus: GroupOrderConfirmationStatus;
    batchTxHash: string | null;
    submittedOrders: string[];
  }
> {
  const existing = await prisma.groupOrder.findUnique({
    where: { id: groupOrderId },
    include: { contributions: true },
  });
  if (!existing) {
    throw new ApiError(404, 'Not Found', 'Group order not found');
  }

  const normalized = walletAddress.toLowerCase();
  const isParticipant =
    existing.farmerWallet.toLowerCase() === normalized ||
    existing.contributions.some((c) => c.buyerWallet.toLowerCase() === normalized);
  if (!isParticipant) {
    throw new ApiError(403, 'Forbidden', 'You do not have access to reconcile this group order');
  }

  if (
    existing.status !== GROUP_ORDER_STATUSES.finalizing &&
    existing.status !== GROUP_ORDER_STATUSES.fulfilling &&
    existing.status !== GROUP_ORDER_STATUSES.fulfilled
  ) {
    throw new ApiError(
      409,
      'Conflict',
      `Group order in status ${existing.status} cannot be reconciled on chain`
    );
  }

  const submission = await submitGroupOrderBatch(groupOrderId, options);
  const refreshed = await prisma.groupOrder.findUnique({
    where: { id: groupOrderId },
    include: { contributions: true },
  });
  if (!refreshed) {
    throw new ApiError(404, 'Not Found', 'Group order not found');
  }

  return {
    ...toGroupOrderDto(refreshed),
    batchTxHash: submission?.batchTxHash ?? refreshed.batchTxHash,
    confirmationStatus:
      submission?.confirmationStatus ??
      (refreshed.status === GROUP_ORDER_STATUSES.fulfilled ? 'confirmed' : 'pending_submission'),
    submittedOrders: submission?.orderIds ?? [],
  };
}

export async function createOrJoinGroupOrder(input: GroupOrderIntentInput): Promise<
  GroupOrderDto & {
    thresholdReached: boolean;
    batchTxHash: string | null;
    submittedOrders: string[];
    confirmationStatus?: GroupOrderConfirmationStatus;
  }
> {
  if (!input.productId) {
    throw new ApiError(400, 'Bad Request', 'productId is required');
  }
  if (!input.buyerWallet) {
    throw new ApiError(400, 'Bad Request', 'buyerWallet is required');
  }
  if (!input.quantity) {
    throw new ApiError(400, 'Bad Request', 'quantity is required');
  }

  const quantity = toDecimal(input.quantity);
  if (quantity.lte(0)) {
    throw new ApiError(400, 'Bad Request', 'quantity must be greater than zero');
  }

  const product = await prisma.product.findUnique({
    where: { id: input.productId },
  });
  if (!product) {
    throw new ApiError(404, 'Not Found', 'Product not found');
  }

  const targetQuantity = input.targetQuantity
    ? toDecimal(input.targetQuantity)
    : (product.stockQuantity ?? quantity);
  const now = new Date();
  const windowMinutes = Math.max(input.expiresInMinutes ?? DEFAULT_EXPIRY_MINUTES, 1);
  const windowEndsAt = new Date(now.getTime() + windowMinutes * 60_000);

  const result = await prisma.$transaction(async (tx) => {
    // security-guardrails-allow: $queryRaw
    // Approved mechanism: pg_advisory_xact_lock serializes concurrent joins for the
    // same product so we never create duplicate active pools. This is a parameterized
    // Prisma.sql call (no string interpolation of user input) and is explicitly
    // allowlisted via the pragma above rather than broadening the guardrail regex.
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${product.id})::bigint)`);
    const activePool = await tx.groupOrder.findFirst({
      where: {
        productId: product.id,
        farmerWallet: product.farmerWallet,
        status: GROUP_ORDER_STATUSES.pending,
        windowEndsAt: { gt: now },
      },
      include: { contributions: true },
      orderBy: { createdAt: 'asc' },
    });

    const groupOrder =
      activePool ??
      (await tx.groupOrder.create({
        data: {
          productId: product.id,
          farmerWallet: product.farmerWallet,
          targetQuantity,
          committedQuantity: new Prisma.Decimal(0),
          currency: product.currency,
          windowEndsAt,
          status: GROUP_ORDER_STATUSES.pending,
        },
        include: { contributions: true },
      }));

    const poolTargetQuantity = activePool ? activePool.targetQuantity : targetQuantity;

    const contribution = await tx.groupOrderContribution.create({
      data: {
        groupOrderId: groupOrder.id,
        buyerWallet: input.buyerWallet,
        quantity,
        unitPrice: product.pricePerUnit,
        currency: product.currency,
      },
    });

    const updatedGroupOrder = await tx.groupOrder.update({
      where: { id: groupOrder.id },
      data: {
        committedQuantity: { increment: quantity },
      },
      include: { contributions: true },
    });

    const thresholdReached = new Prisma.Decimal(updatedGroupOrder.committedQuantity).gte(
      poolTargetQuantity
    );
    const finalizationClaimed =
      thresholdReached &&
      (
        await tx.groupOrder.updateMany({
          where: { id: groupOrder.id, status: GROUP_ORDER_STATUSES.pending },
          data: { status: GROUP_ORDER_STATUSES.finalizing },
        })
      ).count === 1;
    return { groupOrder: updatedGroupOrder, contribution, thresholdReached, finalizationClaimed };
  });

  await notifyProgress(
    result.groupOrder.id,
    input.buyerWallet,
    result.groupOrder.farmerWallet,
    quantity.toString(),
    result.groupOrder.currency
  );

  if (!result.finalizationClaimed) {
    return {
      ...toGroupOrderDto(result.groupOrder),
      thresholdReached: result.thresholdReached,
      batchTxHash: result.groupOrder.batchTxHash,
      submittedOrders: [],
    };
  }

  const submission = await submitGroupOrderBatch(result.groupOrder.id);
  const fulfilled = await prisma.groupOrder.findUnique({
    where: { id: result.groupOrder.id },
    include: { contributions: true },
  });

  if (!fulfilled) {
    throw new ApiError(500, 'Internal Server Error', 'Failed to finalize group order');
  }

  return {
    ...toGroupOrderDto(fulfilled),
    thresholdReached: true,
    batchTxHash: submission?.batchTxHash ?? fulfilled.batchTxHash,
    submittedOrders: submission?.orderIds ?? [],
    confirmationStatus:
      submission?.confirmationStatus ??
      (fulfilled.status === GROUP_ORDER_STATUSES.fulfilled ? 'confirmed' : 'pending_submission'),
  };
}

export async function expireGroupOrders(now = new Date()): Promise<GroupOrderDto[]> {
  const expiredOrders = await prisma.groupOrder.findMany({
    where: {
      status: GROUP_ORDER_STATUSES.pending,
      windowEndsAt: { lte: now },
    },
    include: { contributions: true },
  });

  const expiredDtos: GroupOrderDto[] = [];

  for (const order of expiredOrders) {
    const claimed = await prisma.$transaction(async (tx) => {
      const claim = await tx.groupOrder.updateMany({
        where: {
          id: order.id,
          status: GROUP_ORDER_STATUSES.pending,
          windowEndsAt: { lte: now },
        },
        data: {
          status: GROUP_ORDER_STATUSES.expired,
          expiredAt: now,
        },
      });
      if (claim.count === 0) return false;

      await tx.groupOrderContribution.updateMany({
        where: { groupOrderId: order.id, status: 'RESERVED' },
        data: { status: GROUP_ORDER_STATUSES.cancelled },
      });
      return true;
    });
    if (!claimed) continue;

    const refreshed = await prisma.groupOrder.findUnique({
      where: { id: order.id },
      include: { contributions: true },
    });

    if (!refreshed) {
      continue;
    }

    await Promise.allSettled(
      uniqueWallets(refreshed).map((wallet) =>
        NotificationService.notify({
          walletAddress: wallet,
          type: NotificationEventType.GROUP_ORDER_EXPIRED,
          orderId: refreshed.id,
          amount: refreshed.committedQuantity.toString(),
          token: refreshed.currency,
        })
      )
    );

    expiredDtos.push(toGroupOrderDto(refreshed));
  }

  return expiredDtos;
}

export async function finalizeReadyGroupOrders(): Promise<void> {
  const ready = await prisma.groupOrder.findMany({
    where: {
      status: { in: [GROUP_ORDER_STATUSES.finalizing, GROUP_ORDER_STATUSES.fulfilling] },
    },
    select: { id: true },
    take: 50,
  });
  for (const order of ready) {
    try {
      await submitGroupOrderBatch(order.id);
    } catch (error) {
      logger.error('[GroupOrder] Failed to process group order settlement/confirmation', {
        groupOrderId: order.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function getGroupOrderById(id: string): Promise<GroupOrderDto> {
  const groupOrder = await prisma.groupOrder.findUnique({
    where: { id },
    include: { contributions: true },
  });
  if (!groupOrder) {
    throw new ApiError(404, 'Not Found', 'Group order not found');
  }
  return toGroupOrderDto(groupOrder);
}
