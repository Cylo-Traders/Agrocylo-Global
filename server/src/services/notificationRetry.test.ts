import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockFindFirst, mockCreate, mockQueueAdd } = vi.hoisted(() => ({
  mockFindFirst: vi.fn(),
  mockCreate: vi.fn(),
  mockQueueAdd: vi.fn(),
}));

vi.mock('@stellar/stellar-sdk', () => ({
  rpc: { Server: vi.fn() },
  scValToNative: vi.fn((v: unknown) => v),
  xdr: { ScVal: { fromXDR: vi.fn() } },
}));

vi.mock('../config/database.js', () => ({
  prisma: {
    notification: {
      findFirst: mockFindFirst,
      create: mockCreate,
    },
  },
}));

vi.mock('./wsManager.js', () => ({
  wsManager: { broadcastTo: vi.fn(), broadcastAuthenticated: vi.fn() },
}));

vi.mock('../config/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../config/sentry.js', () => ({ captureAlert: vi.fn() }));

vi.mock('../config/index.js', () => ({
  config: {
    contractId: 'CTEST',
    governanceContractId: '',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    nodeEnv: 'test',
  },
}));

vi.mock('./events/blockchainEventIngestionService.js', () => ({
  BlockchainEventIngestionService: { ingestEvent: vi.fn() },
}));

vi.mock('./events/escrowEventIngestionService.js', () => ({
  EscrowEventIngestionService: { ingestEvent: vi.fn() },
}));

vi.mock('./promMetrics.js', () => ({
  contractWatcherEventsPerPoll: { observe: vi.fn() },
  contractWatcherPagesPerPoll: { observe: vi.fn() },
  contractWatcherUnhandledTotal: { inc: vi.fn() },
}));

vi.mock('../queues/queues.js', () => ({
  getNotificationsQueue: () => ({ add: mockQueueAdd }),
}));

import { NotificationService } from './notificationService.js';
import { NotificationEventType } from '../enums/notificationEventType.js';
import { dispatchEvent } from './contractWatcher.js';

describe('Notification retry and idempotency (#1519)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindFirst.mockResolvedValue(null);
    mockQueueAdd.mockResolvedValue({});
  });

  it('propagates DB failure and deduplicates retry without duplicate rows', async () => {
    mockCreate
      .mockRejectedValueOnce(new Error('Transient DB error'))
      .mockResolvedValueOnce({
        id: 'notif-1',
        walletAddress: 'BUYER_1',
        message: 'Order #ord-1 created',
        orderId: 'ord-1',
        type: NotificationEventType.ORDER_CREATED,
        createdAt: new Date(),
      });

    await expect(
      NotificationService.notify({
        walletAddress: 'BUYER_1',
        type: NotificationEventType.ORDER_CREATED,
        orderId: 'ord-1',
        amount: '100',
        token: 'USDC',
      })
    ).rejects.toThrow('Transient DB error');

    // First retry succeeds and persists row once
    await NotificationService.notify({
      walletAddress: 'BUYER_1',
      type: NotificationEventType.ORDER_CREATED,
      orderId: 'ord-1',
      amount: '100',
      token: 'USDC',
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);

    // Subsequent duplicate retry sees persisted row via findFirst and does not insert again
    mockFindFirst.mockResolvedValueOnce({ id: 'notif-1' });
    await NotificationService.notify({
      walletAddress: 'BUYER_1',
      type: NotificationEventType.ORDER_CREATED,
      orderId: 'ord-1',
      amount: '100',
      token: 'USDC',
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('retries partial recipient failure without duplicating saved rows', async () => {
    const savedWallets = new Set<string>();
    mockFindFirst.mockImplementation(async ({ where }: { where: { walletAddress: string } }) =>
      savedWallets.has(where.walletAddress) ? { id: `existing-${where.walletAddress}` } : null
    );
    let farmerFailedOnce = false;
    mockCreate.mockImplementation(async ({ data }: { data: { walletAddress: string } }) => {
      if (data.walletAddress === 'FARMER_1' && !farmerFailedOnce) {
        farmerFailedOnce = true;
        throw new Error('Temporary farmer DB error');
      }
      savedWallets.add(data.walletAddress);
      return {
        id: `notif-${data.walletAddress}`,
        walletAddress: data.walletAddress,
        message: 'ok',
        orderId: 'ord-2',
        type: NotificationEventType.ORDER_CREATED,
        createdAt: new Date(),
      };
    });

    await expect(
      NotificationService.notifyFromEscrowEvent({
        action: 'created',
        buyerAddress: 'BUYER_1',
        farmerAddress: 'FARMER_1',
        orderId: 'ord-2',
        amount: '50',
        token: 'XLM',
      })
    ).rejects.toThrow('Temporary farmer DB error');

    // Retry only inserts FARMER_1 because BUYER_1 was already persisted cleanly
    await NotificationService.notifyFromEscrowEvent({
      action: 'created',
      buyerAddress: 'BUYER_1',
      farmerAddress: 'FARMER_1',
      orderId: 'ord-2',
      amount: '50',
      token: 'XLM',
    });

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(savedWallets).toEqual(new Set(['BUYER_1', 'FARMER_1']));
  });

  it('enqueues BullMQ retry job when contractWatcher notification persistence fails', async () => {
    mockCreate.mockRejectedValueOnce(new Error('DB connection lost'));

    dispatchEvent('created', ['ord-7', 'BUYER_7', 'FARMER_7', '250', 'USDC'], 700);

    // Wait for microtask rejection handler to enqueue retry
    await vi.waitFor(() => {
      expect(mockQueueAdd).toHaveBeenCalledWith(
        'retry-escrow-notification',
        expect.objectContaining({
          action: 'created',
          orderId: 'ord-7',
          sourceEventId: 'escrow:created:700:ord-7',
        }),
        expect.objectContaining({
          attempts: 5,
          jobId: 'retry-escrow-notification:escrow:created:700:ord-7',
        })
      );
    });
  });
});
