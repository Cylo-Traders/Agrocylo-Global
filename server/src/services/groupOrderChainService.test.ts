import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSendTransaction, mockGetTransaction, mockGetAccount, mockPrepareTransaction } =
  vi.hoisted(() => ({
    mockSendTransaction: vi.fn(),
    mockGetTransaction: vi.fn(),
    mockGetAccount: vi.fn(),
    mockPrepareTransaction: vi.fn(),
  }));

vi.mock('@stellar/stellar-sdk', () => ({
  rpc: {
    Server: vi.fn(() => ({
      sendTransaction: mockSendTransaction,
      getTransaction: mockGetTransaction,
      getAccount: mockGetAccount,
      prepareTransaction: mockPrepareTransaction,
    })),
  },
  Contract: vi.fn(() => ({ call: vi.fn() })),
  Keypair: {
    fromSecret: vi.fn(() => ({ publicKey: () => 'GPUBLICKEY123456' })),
  },
  TransactionBuilder: Object.assign(
    vi.fn(() => ({
      addOperation: vi.fn().mockReturnThis(),
      setTimeout: vi.fn().mockReturnThis(),
      build: vi.fn(() => ({ sign: vi.fn() })),
    })),
    {
      fromXDR: vi.fn(() => ({ sign: vi.fn() })),
    }
  ),
  nativeToScVal: vi.fn((val: unknown) => val),
  scValToNative: vi.fn((val: unknown) => val),
}));

vi.mock('../config/database.js', () => ({
  prisma: {
    order: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

vi.mock('../config/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  confirmGroupOrderBatchOnChain,
  isValidChainTxHash,
  submitGroupOrderBatchOnChain,
} from './groupOrderChainService.js';

describe('groupOrderChainService (#1520)', () => {
  const REAL_TX_HASH = 'b'.repeat(64);
  const SIGNED_XDR = 'AAAAAgAAAAA=';

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['CONTRACT_ID'];
    delete process.env['GROUP_ORDER_SIGNER_SECRET'];
  });

  it('rejects locally fabricated group-batch hashes', async () => {
    expect(isValidChainTxHash('group-batch:go1:abc123')).toBe(false);
    expect(isValidChainTxHash(REAL_TX_HASH)).toBe(true);

    const res = await confirmGroupOrderBatchOnChain('group-batch:go1:abc123', [
      { contributionId: 'c1', buyerWallet: 'B1', amount: '10', orderIdOnChain: null },
    ]);
    expect(res.status).toBe('FAILED');
  });

  it('returns UNCONFIGURED when chain config is missing without fabricating hashes', async () => {
    const res = await submitGroupOrderBatchOnChain({
      groupOrderId: 'go1',
      farmerWallet: 'F1',
      currency: 'USDC',
      contributions: [
        { contributionId: 'c1', buyerWallet: 'B1', amount: '10', orderIdOnChain: null },
      ],
    });

    expect(res.status).toBe('UNCONFIGURED');
    expect(res.txHash).toBeUndefined();
    expect(res.orderIdsByContribution).toEqual({});
  });

  it('tracks pending confirmation, failed, and confirmed chain states', async () => {
    mockSendTransaction.mockResolvedValueOnce({ status: 'PENDING', hash: REAL_TX_HASH });
    mockGetTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' });

    const pending = await submitGroupOrderBatchOnChain({
      groupOrderId: 'go1',
      farmerWallet: 'F1',
      currency: 'USDC',
      signedXdr: SIGNED_XDR,
      contributions: [
        { contributionId: 'c1', buyerWallet: 'B1', amount: '10', orderIdOnChain: null },
      ],
    });
    expect(pending.status).toBe('PENDING_CONFIRMATION');
    expect(pending.txHash).toBe(REAL_TX_HASH);

    mockGetTransaction.mockResolvedValueOnce({ status: 'FAILED' });
    const failed = await confirmGroupOrderBatchOnChain(REAL_TX_HASH, [
      { contributionId: 'c1', buyerWallet: 'B1', amount: '10', orderIdOnChain: null },
    ]);
    expect(failed.status).toBe('FAILED');

    mockGetTransaction.mockResolvedValueOnce({ status: 'SUCCESS', returnValue: 404n });
    const confirmed = await confirmGroupOrderBatchOnChain(REAL_TX_HASH, [
      { contributionId: 'c1', buyerWallet: 'B1', amount: '10', orderIdOnChain: null },
    ]);
    expect(confirmed.status).toBe('CONFIRMED');
    expect(confirmed.orderIdsByContribution).toEqual({ c1: '404' });
  });
});
