import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@prisma/client', () => ({
  Prisma: {
    sql: (parts: TemplateStringsArray, ...values: unknown[]) => ({ parts, values }),
    Decimal: class Decimal {
      private readonly value: number;

      constructor(value: unknown) {
        this.value = Number(value);
      }

      lte(other: unknown) {
        return this.value <= Number(other);
      }

      gte(other: unknown) {
        return this.value >= Number(other);
      }

      toString() {
        return String(this.value);
      }
    },
  },
}));

const dbMock = vi.hoisted(() => {
  const mock: any = {};
  mock.prisma = {
    product: {
      findUnique: vi.fn(),
    },
    groupOrder: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    groupOrderContribution: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    order: {
      create: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: (client: any) => Promise<unknown>) => cb(mock.prisma as never)),
  };
  return mock;
});

vi.mock('../config/database.js', () => ({
  prisma: dbMock.prisma,
}));

vi.mock('./notificationService.js', () => ({
  NotificationService: {
    notify: vi.fn(),
  },
}));

const chainMock = vi.hoisted(() => ({
  submitGroupOrderBatchOnChain: vi.fn(),
  confirmGroupOrderBatchOnChain: vi.fn(),
}));

vi.mock('./groupOrderChainService.js', () => ({
  submitGroupOrderBatchOnChain: chainMock.submitGroupOrderBatchOnChain,
  confirmGroupOrderBatchOnChain: chainMock.confirmGroupOrderBatchOnChain,
  isValidChainTxHash: (txHash: string | null | undefined) =>
    Boolean(txHash && !txHash.startsWith('group-batch:') && /^[0-9a-f]{64}$/i.test(txHash)),
}));

import { prisma } from '../config/database.js';
import { NotificationService } from './notificationService.js';
import {
  createOrJoinGroupOrder,
  expireGroupOrders,
  finalizeReadyGroupOrders,
  reconcileGroupOrderBatch,
} from './groupOrderService.js';

const prismaMock = prisma as unknown as {
  product: { findUnique: ReturnType<typeof vi.fn> };
  groupOrder: {
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
  groupOrderContribution: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  order: {
    create: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
  $queryRaw: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.groupOrder.updateMany.mockResolvedValue({ count: 1 });
});

describe('groupOrderService', () => {
  const REAL_TX_HASH = 'a'.repeat(64);

  it('submits & confirms batch before marking FULFILLED (#1520)', async () => {
    prismaMock.product.findUnique.mockResolvedValue({
      id: 'p1',
      farmerWallet: 'FARMER',
      currency: 'USDC',
      pricePerUnit: {
        toString: () => '12.50',
      },
      stockQuantity: null,
    } as never);
    prismaMock.groupOrder.findFirst.mockResolvedValue(null);
    prismaMock.groupOrder.create.mockResolvedValue({
      id: 'go1',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: {
        toString: () => '5',
      },
      committedQuantity: {
        toString: () => '0',
      },
      currency: 'USDC',
      status: 'PENDING',
      windowEndsAt: new Date('2026-07-27T01:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [],
    } as never);
    prismaMock.groupOrderContribution.create.mockResolvedValue({
      id: 'c1',
      buyerWallet: 'BUYER',
      quantity: {
        toString: () => '5',
      },
      unitPrice: {
        toString: () => '12.50',
      },
      currency: 'USDC',
      status: 'RESERVED',
      orderIdOnChain: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
    } as never);

    const finalizingOrder = {
      id: 'go1',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: { toString: () => '5' },
      committedQuantity: { toString: () => '5' },
      currency: 'USDC',
      status: 'FINALIZING',
      windowEndsAt: new Date('2026-07-27T01:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [
        {
          id: 'c1',
          buyerWallet: 'BUYER',
          quantity: { toString: () => '5' },
          unitPrice: { toString: () => '12.50' },
          currency: 'USDC',
          status: 'RESERVED',
          orderIdOnChain: null,
          createdAt: new Date('2026-07-27T00:00:00.000Z'),
          updatedAt: new Date('2026-07-27T00:00:00.000Z'),
        },
      ],
    };
    const fulfilledOrder = {
      ...finalizingOrder,
      status: 'FULFILLED',
      batchTxHash: REAL_TX_HASH,
      fulfilledAt: new Date('2026-07-27T00:10:00.000Z'),
      contributions: [
        {
          ...finalizingOrder.contributions[0],
          status: 'FULFILLED',
          orderIdOnChain: '42',
        },
      ],
    };

    prismaMock.groupOrder.update.mockResolvedValue({
      ...finalizingOrder,
      status: 'PENDING',
    } as never);
    prismaMock.groupOrder.findUnique
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(fulfilledOrder as never);
    chainMock.submitGroupOrderBatchOnChain.mockResolvedValue({
      status: 'CONFIRMED',
      txHash: REAL_TX_HASH,
      orderIdsByContribution: { c1: '42' },
    });
    prismaMock.order.create.mockResolvedValue({ orderIdOnChain: '42' } as never);

    const result = await createOrJoinGroupOrder({
      productId: 'p1',
      buyerWallet: 'BUYER',
      quantity: '5',
      targetQuantity: '5',
    });

    expect(result.thresholdReached).toBe(true);
    expect(result.batchTxHash).toBe(REAL_TX_HASH);
    expect(result.batchTxHash).not.toMatch(/^group-batch:/);
    expect(result.submittedOrders).toEqual(['42']);
    expect(result.status).toBe('FULFILLED');
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orderIdOnChain: '42',
          txHash: REAL_TX_HASH,
        }),
      })
    );
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(NotificationService.notify).toHaveBeenCalled();
  });

  it('retains FULFILLING while pending & confirms without resubmitting (#1520)', async () => {
    const pendingOrder = {
      id: 'go2',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: { toString: () => '5' },
      committedQuantity: { toString: () => '5' },
      currency: 'USDC',
      status: 'FINALIZING',
      windowEndsAt: new Date('2026-07-27T01:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [
        {
          id: 'c2',
          buyerWallet: 'BUYER',
          quantity: { toString: () => '5' },
          unitPrice: { toString: () => '12.50' },
          currency: 'USDC',
          status: 'RESERVED',
          orderIdOnChain: null,
          createdAt: new Date('2026-07-27T00:00:00.000Z'),
          updatedAt: new Date('2026-07-27T00:00:00.000Z'),
        },
      ],
    };
    const fulfillingOrder = {
      ...pendingOrder,
      status: 'FULFILLING',
      batchTxHash: REAL_TX_HASH,
    };
    const confirmedOrder = {
      ...fulfillingOrder,
      status: 'FULFILLED',
      fulfilledAt: new Date('2026-07-27T00:05:00.000Z'),
      contributions: [
        {
          ...pendingOrder.contributions[0],
          status: 'FULFILLED',
          orderIdOnChain: '77',
        },
      ],
    };

    prismaMock.groupOrder.findMany.mockResolvedValueOnce([{ id: 'go2' }] as never);
    prismaMock.groupOrder.findUnique
      .mockResolvedValueOnce(pendingOrder as never)
      .mockResolvedValueOnce(pendingOrder as never);
    chainMock.submitGroupOrderBatchOnChain.mockResolvedValueOnce({
      status: 'PENDING_CONFIRMATION',
      txHash: REAL_TX_HASH,
      orderIdsByContribution: {},
    });

    await finalizeReadyGroupOrders();

    expect(prismaMock.order.create).not.toHaveBeenCalled();
    expect(prismaMock.groupOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FULFILLING',
          batchTxHash: REAL_TX_HASH,
          fulfilledAt: null,
        }),
      })
    );

    // Confirms already-submitted hash without re-submitting
    prismaMock.groupOrder.findUnique
      .mockResolvedValueOnce(fulfillingOrder as never)
      .mockResolvedValueOnce(fulfillingOrder as never)
      .mockResolvedValueOnce(fulfillingOrder as never)
      .mockResolvedValueOnce(confirmedOrder as never);
    chainMock.confirmGroupOrderBatchOnChain.mockResolvedValueOnce({
      status: 'CONFIRMED',
      txHash: REAL_TX_HASH,
      orderIdsByContribution: { c2: '77' },
    });

    const reconciled = await reconcileGroupOrderBatch('go2', 'BUYER');

    expect(chainMock.submitGroupOrderBatchOnChain).toHaveBeenCalledTimes(1);
    expect(chainMock.confirmGroupOrderBatchOnChain).toHaveBeenCalledWith(
      REAL_TX_HASH,
      expect.any(Array)
    );
    expect(reconciled.status).toBe('FULFILLED');
    expect(reconciled.submittedOrders).toEqual(['77']);
  });

  it('reverts to FINALIZING on failure and retries without duplicates (#1520)', async () => {
    const finalizingOrder = {
      id: 'go3',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: { toString: () => '5' },
      committedQuantity: { toString: () => '5' },
      currency: 'USDC',
      status: 'FINALIZING',
      windowEndsAt: new Date('2026-07-27T01:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [
        {
          id: 'c3',
          buyerWallet: 'BUYER',
          quantity: { toString: () => '5' },
          unitPrice: { toString: () => '12.50' },
          currency: 'USDC',
          status: 'RESERVED',
          orderIdOnChain: null,
          createdAt: new Date('2026-07-27T00:00:00.000Z'),
          updatedAt: new Date('2026-07-27T00:00:00.000Z'),
        },
      ],
    };
    const fulfilledOrder = {
      ...finalizingOrder,
      status: 'FULFILLED',
      batchTxHash: REAL_TX_HASH,
      fulfilledAt: new Date('2026-07-27T00:08:00.000Z'),
      contributions: [
        {
          ...finalizingOrder.contributions[0],
          status: 'FULFILLED',
          orderIdOnChain: '88',
        },
      ],
    };

    prismaMock.groupOrder.findUnique
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(finalizingOrder as never);
    chainMock.submitGroupOrderBatchOnChain.mockResolvedValueOnce({
      status: 'FAILED',
      orderIdsByContribution: {},
      error: 'RPC unavailable',
    });

    const failedAttempt = await reconcileGroupOrderBatch('go3', 'FARMER');

    expect(failedAttempt.status).toBe('FINALIZING');
    expect(failedAttempt.batchTxHash).toBeNull();
    expect(failedAttempt.confirmationStatus).toBe('failed');
    expect(prismaMock.order.create).not.toHaveBeenCalled();

    // Retry succeeds cleanly without creating duplicate orders
    prismaMock.groupOrder.findUnique
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(finalizingOrder as never)
      .mockResolvedValueOnce(fulfilledOrder as never);
    chainMock.submitGroupOrderBatchOnChain.mockResolvedValueOnce({
      status: 'CONFIRMED',
      txHash: REAL_TX_HASH,
      orderIdsByContribution: { c3: '88' },
    });

    const retryResult = await reconcileGroupOrderBatch('go3', 'FARMER');
    expect(retryResult.status).toBe('FULFILLED');
    expect(retryResult.submittedOrders).toEqual(['88']);
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1);
  });

  it('keeps the pool open when the threshold is not reached', async () => {
    prismaMock.product.findUnique.mockResolvedValue({
      id: 'p1',
      farmerWallet: 'FARMER',
      currency: 'USDC',
      pricePerUnit: {
        toString: () => '12.50',
      },
      stockQuantity: null,
    } as never);
    prismaMock.groupOrder.findFirst.mockResolvedValue(null);
    prismaMock.groupOrder.create.mockResolvedValue({
      id: 'go1',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: {
        toString: () => '10',
      },
      committedQuantity: {
        toString: () => '0',
      },
      currency: 'USDC',
      status: 'PENDING',
      windowEndsAt: new Date('2026-07-27T01:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [],
    } as never);
    prismaMock.groupOrderContribution.create.mockResolvedValue({
      id: 'c1',
      buyerWallet: 'BUYER',
      quantity: {
        toString: () => '3',
      },
      unitPrice: {
        toString: () => '12.50',
      },
      currency: 'USDC',
      status: 'RESERVED',
      orderIdOnChain: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
    } as never);
    prismaMock.groupOrder.update.mockResolvedValue({
      id: 'go1',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: {
        toString: () => '10',
      },
      committedQuantity: {
        toString: () => '3',
      },
      currency: 'USDC',
      status: 'PENDING',
      windowEndsAt: new Date('2026-07-27T01:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [],
    } as never);

    const result = await createOrJoinGroupOrder({
      productId: 'p1',
      buyerWallet: 'BUYER',
      quantity: '3',
      targetQuantity: '10',
    });

    expect(result.thresholdReached).toBe(false);
    expect(result.status).toBe('PENDING');
    expect(result.submittedOrders).toHaveLength(0);
    expect(prismaMock.order.create).not.toHaveBeenCalled();
  });

  it('expires stale pools and cancels reserved contributions', async () => {
    prismaMock.groupOrder.findMany.mockResolvedValue([
      {
        id: 'go1',
        productId: 'p1',
        farmerWallet: 'FARMER',
        targetQuantity: {
          toString: () => '10',
        },
        committedQuantity: {
          toString: () => '4',
        },
        currency: 'USDC',
        status: 'PENDING',
        windowEndsAt: new Date('2026-07-26T23:00:00.000Z'),
        batchTxHash: null,
        fulfilledAt: null,
        expiredAt: null,
        createdAt: new Date('2026-07-26T22:00:00.000Z'),
        updatedAt: new Date('2026-07-26T22:00:00.000Z'),
        contributions: [
          {
            id: 'c1',
            buyerWallet: 'BUYER',
            quantity: {
              toString: () => '4',
            },
            unitPrice: {
              toString: () => '12.50',
            },
            currency: 'USDC',
            status: 'RESERVED',
            orderIdOnChain: null,
            createdAt: new Date('2026-07-26T22:00:00.000Z'),
            updatedAt: new Date('2026-07-26T22:00:00.000Z'),
          },
        ],
      },
    ] as never);
    prismaMock.groupOrder.update.mockResolvedValue({} as never);
    prismaMock.groupOrderContribution.updateMany.mockResolvedValue({ count: 1 } as never);
    prismaMock.groupOrder.findUnique.mockResolvedValue({
      id: 'go1',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: {
        toString: () => '10',
      },
      committedQuantity: {
        toString: () => '4',
      },
      currency: 'USDC',
      status: 'EXPIRED',
      windowEndsAt: new Date('2026-07-26T23:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: new Date('2026-07-27T00:00:00.000Z'),
      createdAt: new Date('2026-07-26T22:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [
        {
          id: 'c1',
          buyerWallet: 'BUYER',
          quantity: {
            toString: () => '4',
          },
          unitPrice: {
            toString: () => '12.50',
          },
          currency: 'USDC',
          status: 'CANCELLED',
          orderIdOnChain: null,
          createdAt: new Date('2026-07-26T22:00:00.000Z'),
          updatedAt: new Date('2026-07-27T00:00:00.000Z'),
        },
      ],
    } as never);

    const expired = await expireGroupOrders(new Date('2026-07-27T00:00:00.000Z'));

    expect(expired).toHaveLength(1);
    expect(expired[0]?.status).toBe('EXPIRED');
    expect(prismaMock.groupOrderContribution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ groupOrderId: 'go1' }),
        data: { status: 'CANCELLED' },
      })
    );
    expect(NotificationService.notify).toHaveBeenCalled();
  });

  it('does not expire or notify a pool after another worker claimed it', async () => {
    prismaMock.groupOrder.findMany.mockResolvedValue([{ id: 'go1', contributions: [] }] as never);
    prismaMock.groupOrder.updateMany.mockResolvedValue({ count: 0 } as never);

    const expired = await expireGroupOrders(new Date('2026-07-27T00:00:00.000Z'));

    expect(expired).toEqual([]);
    expect(prismaMock.groupOrder.findUnique).not.toHaveBeenCalled();
    expect(NotificationService.notify).not.toHaveBeenCalled();
    expect(prismaMock.groupOrderContribution.updateMany).not.toHaveBeenCalled();
  });
});
