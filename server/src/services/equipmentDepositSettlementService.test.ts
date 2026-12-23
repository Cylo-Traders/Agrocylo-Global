import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  confirmEquipmentDepositSettlementOnChain,
  isValidSettlementTxHash,
  settleEquipmentDepositOnChain,
  toDepositStroops,
} from './equipmentDepositSettlementService.js';

const mockGetTransaction = vi.fn();
const mockSendTransaction = vi.fn();

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(function () {
        return {
          getTransaction: mockGetTransaction,
          sendTransaction: mockSendTransaction,
        };
      }),
    },
  };
});

describe('equipmentDepositSettlementService', () => {
  const VALID_HASH = 'f'.repeat(64);

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.EQUIPMENT_DEPOSIT_SIGNER_SECRET;
    delete process.env.GROUP_ORDER_SIGNER_SECRET;
    delete process.env.CONTRACT_ID;
    delete process.env.TOKEN_CONTRACT_ID;
  });

  it('validates 64-character hex settlement transaction hashes', () => {
    expect(isValidSettlementTxHash(VALID_HASH)).toBe(true);
    expect(isValidSettlementTxHash('not-a-hash')).toBe(false);
    expect(isValidSettlementTxHash('')).toBe(false);
    expect(isValidSettlementTxHash(null)).toBe(false);
  });

  it('converts decimal deposit amounts to stroops accurately', () => {
    expect(toDepositStroops('100')).toBe(1_000_000_000n);
    expect(toDepositStroops('12.5')).toBe(125_000_000n);
    expect(() => toDepositStroops('-5')).toThrow();
  });

  it('maps Soroban getTransaction states to CONFIRMED, PENDING, and FAILED', async () => {
    mockGetTransaction.mockResolvedValueOnce({ status: 'SUCCESS' });
    await expect(confirmEquipmentDepositSettlementOnChain(VALID_HASH)).resolves.toEqual({
      status: 'CONFIRMED',
      txHash: VALID_HASH,
    });

    mockGetTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' });
    await expect(confirmEquipmentDepositSettlementOnChain(VALID_HASH)).resolves.toEqual({
      status: 'PENDING',
      txHash: VALID_HASH,
    });

    mockGetTransaction.mockResolvedValueOnce({ status: 'FAILED' });
    const failed = await confirmEquipmentDepositSettlementOnChain(VALID_HASH);
    expect(failed.status).toBe('FAILED');
    expect(failed.txHash).toBe(VALID_HASH);
  });

  it('fails closed when unconfigured instead of faking a confirmed refund', async () => {
    const res = await settleEquipmentDepositOnChain({
      rentalId: 'er-1',
      action: 'REFUND',
      amount: '100',
      currency: 'XLM',
      recipientWallet: 'GRENTER',
    });

    expect(res.status).toBe('FAILED');
    expect(res.txHash).toBeUndefined();
    expect(res.error).toContain('not configured');
  });

  it('verifies a caller-supplied txHash on chain', async () => {
    mockGetTransaction.mockResolvedValueOnce({ status: 'SUCCESS' });

    const res = await settleEquipmentDepositOnChain({
      rentalId: 'er-1',
      action: 'REFUND',
      amount: '100',
      currency: 'XLM',
      recipientWallet: 'GRENTER',
      txHash: VALID_HASH,
    });

    expect(res).toEqual({ status: 'CONFIRMED', txHash: VALID_HASH });
    expect(mockGetTransaction).toHaveBeenCalledWith(VALID_HASH);
  });

  describe('toDepositStroops precision', () => {
    it('accepts amount with exactly 7 fractional digits (maximal precision)', () => {
      expect(toDepositStroops('1.1234567')).toBe(11_234_567n);
    });

    it('rejects amount with more than 7 fractional digits', () => {
      expect(() => toDepositStroops('1.00000001')).toThrow(
        'Deposit amount exceeds maximum precision of 7 decimal places',
      );
      expect(() => toDepositStroops('1.12345678')).toThrow(
        'Deposit amount exceeds maximum precision of 7 decimal places',
      );
    });

    it('accepts whole number amount with no fractional part', () => {
      expect(toDepositStroops('100')).toBe(1_000_000_000n);
    });

    it('accepts amount with fewer than 7 fractional digits', () => {
      expect(toDepositStroops('12.5')).toBe(125_000_000n);
    });
  });
});
