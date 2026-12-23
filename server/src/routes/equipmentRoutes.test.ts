import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../app.js';
import { prisma } from '../config/database.js';
import {
  confirmEquipmentDepositSettlementOnChain,
  settleEquipmentDepositOnChain,
} from '../services/equipmentDepositSettlementService.js';

const JWT_SECRET = 'test-secret-at-least-32-chars-long!!';
const OWNER_WALLET = 'GOWNERWALLET11111111111111111111111111111111111111111111';
const RENTER_WALLET = 'GRENTERWALLET2222222222222222222222222222222222222222222';
const ADMIN_WALLET = 'GADMINWALLET33333333333333333333333333333333333333333333';
const STRANGER_WALLET = 'GSTRANGERWALLET44444444444444444444444444444444444444444';
const VALID_TX_HASH = 'a'.repeat(64);
const PENDING_TX_HASH = 'b'.repeat(64);
const RETRY_TX_HASH = 'c'.repeat(64);

const bearer = (walletAddress: string, role: 'FARMER' | 'BUYER' | 'ADMIN' = 'FARMER') =>
  `Bearer ${jwt.sign({ walletAddress, role }, JWT_SECRET)}`;

vi.mock('../config/database.js', () => ({
  prisma: {
    equipmentListing: {
      create: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    equipmentRental: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    equipmentDepositSettlement: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));

vi.mock('../services/equipmentDepositSettlementService.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../services/equipmentDepositSettlementService.js')>();
  return {
    ...actual,
    settleEquipmentDepositOnChain: vi.fn(),
    confirmEquipmentDepositSettlementOnChain: vi.fn(),
  };
});

describe('Equipment Marketplace routes & deposit settlement (Issues #657, #1546)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(prisma.$transaction).mockImplementation(async (callback: any) => callback(prisma));
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any);
  });

  it('POST /equipment/listings creates a seed or tool listing for authenticated farmer', async () => {
    const mockListing = {
      id: 'el-1',
      ownerWallet: OWNER_WALLET,
      title: 'Tractor Rental',
      listingType: 'EQUIPMENT_RENTAL',
      pricePerUnit: '50.00',
      depositAmount: '100.00',
      currency: 'XLM',
      unit: 'day',
      isAvailable: true,
    };

    vi.mocked(prisma.equipmentListing.create).mockResolvedValue(mockListing as any);

    const res = await request(app)
      .post('/equipment/listings')
      .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
      .send({
        ownerWallet: OWNER_WALLET,
        title: 'Tractor Rental',
        listingType: 'EQUIPMENT_RENTAL',
        pricePerUnit: '50.00',
        depositAmount: '100.00',
        currency: 'XLM',
        unit: 'day',
      });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe('el-1');
    expect(res.body.listingType).toBe('EQUIPMENT_RENTAL');
  });

  it('rejects deposit amount with more than 7 fractional digits', async () => {
    const res = await request(app)
      .post('/equipment/listings')
      .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
      .send({
        ownerWallet: OWNER_WALLET,
        title: 'Tractor Rental',
        listingType: 'EQUIPMENT_RENTAL',
        pricePerUnit: '50.00',
        depositAmount: '1.00000001',
        currency: 'XLM',
        unit: 'day',
      });

    expect(res.status).toBe(400);
    expect(res.body.detail).toContain('precision');
  });

  it('accepts deposit amount with exactly 7 fractional digits', async () => {
    const res = await request(app)
      .post('/equipment/listings')
      .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
      .send({
        ownerWallet: OWNER_WALLET,
        title: 'Tractor Rental',
        listingType: 'EQUIPMENT_RENTAL',
        pricePerUnit: '50.00',
        depositAmount: '1.1234567',
        currency: 'XLM',
        unit: 'day',
      });

    expect(res.status).toBe(201);
  });

  it('accepts whole number deposit amount', async () => {
    const res = await request(app)
      .post('/equipment/listings')
      .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
      .send({
        ownerWallet: OWNER_WALLET,
        title: 'Tractor Rental',
        listingType: 'EQUIPMENT_RENTAL',
        pricePerUnit: '50.00',
        depositAmount: '100',
        currency: 'XLM',
        unit: 'day',
      });

    expect(res.status).toBe(201);
  });

  it('POST /equipment/rent creates rental with HELD deposit status', async () => {
    vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
      id: 'el-1',
      isAvailable: true,
      listingType: 'EQUIPMENT_RENTAL',
      depositAmount: '100.00',
    } as any);
    vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue(null as any);

    const mockRental = {
      id: 'er-1',
      listingId: 'el-1',
      renterWallet: RENTER_WALLET,
      startDate: new Date('2026-08-01'),
      endDate: new Date('2026-08-05'),
      status: 'ACTIVE',
      depositAmount: '100.00',
      depositRefunded: false,
      depositStatus: 'HELD',
    };

    vi.mocked(prisma.equipmentRental.create).mockResolvedValue(mockRental as any);

    const res = await request(app).post('/equipment/rent').set('Authorization', bearer(RENTER_WALLET, 'BUYER')).send({
      listingId: 'el-1',
      renterWallet: RENTER_WALLET,
      startDate: '2026-08-01',
      endDate: '2026-08-05',
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('ACTIVE');
    expect(res.body.depositStatus).toBe('HELD');
    expect(res.body.depositRefunded).toBe(false);
  });

  it('rejects invalid dates and non-rental listings', async () => {
    vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
      id: 'el-1',
      isAvailable: true,
      listingType: 'TOOL',
    } as any);

    const wrongType = await request(app).post('/equipment/rent').set('Authorization', bearer(RENTER_WALLET, 'BUYER')).send({
      listingId: 'el-1',
      renterWallet: RENTER_WALLET,
      startDate: '2026-08-01',
      endDate: '2026-08-05',
    });
    expect(wrongType.status).toBe(400);

    vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
      id: 'el-1',
      isAvailable: true,
      listingType: 'EQUIPMENT_RENTAL',
    } as any);
    const invalidDate = await request(app).post('/equipment/rent').set('Authorization', bearer(RENTER_WALLET, 'BUYER')).send({
      listingId: 'el-1',
      renterWallet: RENTER_WALLET,
      startDate: 'not-a-date',
      endDate: '2026-08-05',
    });
    expect(invalidDate.status).toBe(400);
  });

  it('rejects an overlapping active rental but permits adjacent intervals', async () => {
    vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
      id: 'el-1',
      isAvailable: true,
      listingType: 'EQUIPMENT_RENTAL',
      depositAmount: '100',
    } as any);
    vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue({ id: 'existing' } as any);

    const conflict = await request(app).post('/equipment/rent').set('Authorization', bearer(RENTER_WALLET, 'BUYER')).send({
      listingId: 'el-1',
      renterWallet: RENTER_WALLET,
      startDate: '2026-08-01',
      endDate: '2026-08-05',
    });
    expect(conflict.status).toBe(409);

    vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.equipmentRental.create).mockResolvedValue({
      id: 'er-2',
      status: 'ACTIVE',
      depositStatus: 'HELD',
      depositRefunded: false,
    } as any);

    const adjacent = await request(app).post('/equipment/rent').set('Authorization', bearer(RENTER_WALLET, 'BUYER')).send({
      listingId: 'el-1',
      renterWallet: RENTER_WALLET,
      startDate: '2026-08-05',
      endDate: '2026-08-06',
    });
    expect(adjacent.status).toBe(201);
  });

  describe('POST /equipment/rentals/:id/return deposit settlement lifecycle', () => {
    const activeRental = {
      id: 'er-1',
      listingId: 'el-1',
      renterWallet: RENTER_WALLET,
      status: 'ACTIVE',
      depositAmount: '100.00',
      depositRefunded: false,
      depositStatus: 'HELD',
      depositEscrowOrderId: '42',
      depositTxHash: null,
      depositSettledAt: null,
      depositDecisionBy: null,
      depositDecisionReason: null,
      depositError: null,
      listing: {
        id: 'el-1',
        ownerWallet: OWNER_WALLET,
        currency: 'XLM',
      },
      depositSettlements: [],
    };

    it('confirms refund only after verified on-chain settlement and persists transaction reference', async () => {
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValue(activeRental as any);
      vi.mocked(prisma.equipmentDepositSettlement.create).mockResolvedValue({
        id: 'settle-1',
        rentalId: 'er-1',
        idempotencyKey: 'idem-refund-1',
        action: 'REFUND',
        status: 'PENDING',
        amount: '100.00',
        currency: 'XLM',
        recipientWallet: RENTER_WALLET,
        authorizedBy: OWNER_WALLET,
        txHash: null,
      } as any);

      vi.mocked(settleEquipmentDepositOnChain).mockResolvedValue({
        status: 'CONFIRMED',
        txHash: VALID_TX_HASH,
      });

      vi.mocked(prisma.equipmentDepositSettlement.update).mockResolvedValue({
        id: 'settle-1',
        rentalId: 'er-1',
        idempotencyKey: 'idem-refund-1',
        action: 'REFUND',
        status: 'CONFIRMED',
        amount: '100.00',
        currency: 'XLM',
        recipientWallet: RENTER_WALLET,
        authorizedBy: OWNER_WALLET,
        txHash: VALID_TX_HASH,
        settledAt: new Date('2026-08-05T12:00:00Z'),
      } as any);

      vi.mocked(prisma.equipmentRental.update)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUND_PENDING',
          depositRefunded: false,
        } as any)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUNDED',
          depositRefunded: true,
          depositTxHash: VALID_TX_HASH,
          depositDecisionBy: OWNER_WALLET,
        } as any);

      const res = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .set('Idempotency-Key', 'idem-refund-1')
        .send({ confirmCondition: true });

      expect(res.status).toBe(200);
      expect(res.body.rental.status).toBe('RETURNED');
      expect(res.body.rental.depositRefunded).toBe(true);
      expect(res.body.rental.depositStatus).toBe('REFUNDED');
      expect(res.body.rental.depositTxHash).toBe(VALID_TX_HASH);
      expect(res.body.settlement.status).toBe('CONFIRMED');
      expect(res.body.settlement.txHash).toBe(VALID_TX_HASH);
      expect(res.body.retryable).toBe(false);
      expect(res.body.message).toContain('refunded');
      expect(res.body.message).toContain(VALID_TX_HASH);
      expect(settleEquipmentDepositOnChain).toHaveBeenCalledTimes(1);
    });

    it('represents failed refund distinctly without claiming refunded, and allows safe retry', async () => {
      // First attempt: settlement fails on chain
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentDepositSettlement.create).mockResolvedValueOnce({
        id: 'settle-fail-1',
        rentalId: 'er-1',
        action: 'REFUND',
        status: 'PENDING',
      } as any);
      vi.mocked(settleEquipmentDepositOnChain).mockResolvedValueOnce({
        status: 'FAILED',
        error: 'Soroban RPC unavailable',
      });
      vi.mocked(prisma.equipmentDepositSettlement.update).mockResolvedValueOnce({
        id: 'settle-fail-1',
        action: 'REFUND',
        status: 'FAILED',
        errorMessage: 'Soroban RPC unavailable',
        txHash: null,
      } as any);
      vi.mocked(prisma.equipmentRental.update)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUND_PENDING',
          depositRefunded: false,
        } as any)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUND_FAILED',
          depositRefunded: false,
          depositError: 'Soroban RPC unavailable',
        } as any);

      const failRes = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .send({ confirmCondition: true });

      expect(failRes.status).toBe(502);
      expect(failRes.body.rental.depositRefunded).toBe(false);
      expect(failRes.body.rental.depositStatus).toBe('REFUND_FAILED');
      expect(failRes.body.settlement.status).toBe('FAILED');
      expect(failRes.body.retryable).toBe(true);
      expect(failRes.body.message).not.toMatch(/deposit .* refunded/i);
      expect(failRes.body.message).toContain('failed');

      // Second attempt: safe retry succeeds
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce({
        ...activeRental,
        status: 'RETURNED',
        depositStatus: 'REFUND_FAILED',
        depositRefunded: false,
        depositError: 'Soroban RPC unavailable',
        depositSettlements: [
          {
            id: 'settle-fail-1',
            idempotencyKey: 'old-key',
            action: 'REFUND',
            status: 'FAILED',
          },
        ],
      } as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce({
        ...activeRental,
        status: 'RETURNED',
        depositStatus: 'REFUND_FAILED',
        depositRefunded: false,
        depositError: 'Soroban RPC unavailable',
        depositSettlements: [
          {
            id: 'settle-fail-1',
            idempotencyKey: 'old-key',
            action: 'REFUND',
            status: 'FAILED',
          },
        ],
      } as any);
      vi.mocked(prisma.equipmentDepositSettlement.create).mockResolvedValueOnce({
        id: 'settle-retry-2',
        rentalId: 'er-1',
        action: 'REFUND',
        status: 'PENDING',
      } as any);
      vi.mocked(settleEquipmentDepositOnChain).mockResolvedValueOnce({
        status: 'CONFIRMED',
        txHash: RETRY_TX_HASH,
      });
      vi.mocked(prisma.equipmentDepositSettlement.update).mockResolvedValueOnce({
        id: 'settle-retry-2',
        action: 'REFUND',
        status: 'CONFIRMED',
        txHash: RETRY_TX_HASH,
      } as any);
      vi.mocked(prisma.equipmentRental.update)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUND_PENDING',
          depositRefunded: false,
        } as any)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUNDED',
          depositRefunded: true,
          depositTxHash: RETRY_TX_HASH,
          depositError: null,
        } as any);

      const retryRes = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .send({ confirmCondition: true });

      expect(retryRes.status).toBe(200);
      expect(retryRes.body.rental.depositRefunded).toBe(true);
      expect(retryRes.body.rental.depositStatus).toBe('REFUNDED');
      expect(retryRes.body.rental.depositTxHash).toBe(RETRY_TX_HASH);
      expect(retryRes.body.settlement.status).toBe('CONFIRMED');
      expect(retryRes.body.retryable).toBe(false);
    });

    it('represents pending settlement with 202 and re-verifies existing txHash on retry without double-paying', async () => {
      // First attempt: submitted, pending confirmation
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentDepositSettlement.create).mockResolvedValueOnce({
        id: 'settle-pend-1',
        rentalId: 'er-1',
        action: 'REFUND',
        status: 'PENDING',
      } as any);
      vi.mocked(settleEquipmentDepositOnChain).mockResolvedValueOnce({
        status: 'PENDING',
        txHash: PENDING_TX_HASH,
      });
      vi.mocked(prisma.equipmentDepositSettlement.update).mockResolvedValueOnce({
        id: 'settle-pend-1',
        action: 'REFUND',
        status: 'PENDING',
        txHash: PENDING_TX_HASH,
      } as any);
      vi.mocked(prisma.equipmentRental.update)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUND_PENDING',
          depositRefunded: false,
        } as any)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'REFUND_PENDING',
          depositRefunded: false,
          depositTxHash: PENDING_TX_HASH,
        } as any);

      const pendingRes = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .send({ confirmCondition: true });

      expect(pendingRes.status).toBe(202);
      expect(pendingRes.body.rental.depositRefunded).toBe(false);
      expect(pendingRes.body.rental.depositStatus).toBe('REFUND_PENDING');
      expect(pendingRes.body.rental.depositTxHash).toBe(PENDING_TX_HASH);
      expect(pendingRes.body.retryable).toBe(true);
      expect(pendingRes.body.message).toContain('pending');

      // Retry: confirms the existing pending txHash without calling settleEquipmentDepositOnChain again
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce({
        ...activeRental,
        status: 'RETURNED',
        depositStatus: 'REFUND_PENDING',
        depositRefunded: false,
        depositTxHash: PENDING_TX_HASH,
        depositSettlements: [
          {
            id: 'settle-pend-1',
            action: 'REFUND',
            status: 'PENDING',
            txHash: PENDING_TX_HASH,
            createdAt: new Date(),
          },
        ],
      } as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce({
        ...activeRental,
        status: 'RETURNED',
        depositStatus: 'REFUND_PENDING',
        depositRefunded: false,
        depositTxHash: PENDING_TX_HASH,
        depositSettlements: [
          {
            id: 'settle-pend-1',
            action: 'REFUND',
            status: 'PENDING',
            txHash: PENDING_TX_HASH,
            createdAt: new Date(),
          },
        ],
      } as any);
      vi.mocked(confirmEquipmentDepositSettlementOnChain).mockResolvedValueOnce({
        status: 'CONFIRMED',
        txHash: PENDING_TX_HASH,
      });
      vi.mocked(prisma.equipmentDepositSettlement.update).mockResolvedValueOnce({
        id: 'settle-pend-1',
        action: 'REFUND',
        status: 'CONFIRMED',
        txHash: PENDING_TX_HASH,
      } as any);
      vi.mocked(prisma.equipmentRental.update).mockResolvedValueOnce({
        ...activeRental,
        status: 'RETURNED',
        depositStatus: 'REFUNDED',
        depositRefunded: true,
        depositTxHash: PENDING_TX_HASH,
      } as any);

      const confirmRes = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .send({ confirmCondition: true });

      expect(confirmRes.status).toBe(200);
      expect(confirmRes.body.rental.depositRefunded).toBe(true);
      expect(confirmRes.body.rental.depositStatus).toBe('REFUNDED');
      expect(confirmEquipmentDepositSettlementOnChain).toHaveBeenCalledWith(PENDING_TX_HASH);
      expect(settleEquipmentDepositOnChain).toHaveBeenCalledTimes(1); // Never submitted twice
    });

    it('prevents duplicate settlement on duplicate return requests and replays idempotently when key matches', async () => {
      const settledRental = {
        ...activeRental,
        status: 'RETURNED',
        depositStatus: 'REFUNDED',
        depositRefunded: true,
        depositTxHash: VALID_TX_HASH,
        depositSettlements: [
          {
            id: 'settle-1',
            rentalId: 'er-1',
            idempotencyKey: 'idem-same-1',
            action: 'REFUND',
            status: 'CONFIRMED',
            txHash: VALID_TX_HASH,
          },
        ],
      };

      // Duplicate without idempotency key -> 409 Conflict, no second settlement
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(settledRental as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(settledRental as any);
      const dupRes = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .send({ confirmCondition: true });

      expect(dupRes.status).toBe(409);
      expect(settleEquipmentDepositOnChain).not.toHaveBeenCalled();

      // Replay with matching idempotency key -> 200 idempotent replay, no second settlement
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(settledRental as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(settledRental as any);
      vi.mocked(prisma.equipmentDepositSettlement.findUnique).mockResolvedValueOnce({
        id: 'settle-1',
        rentalId: 'er-1',
        idempotencyKey: 'idem-same-1',
        action: 'REFUND',
        status: 'CONFIRMED',
        txHash: VALID_TX_HASH,
      } as any);

      const replayRes = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .set('Idempotency-Key', 'idem-same-1')
        .send({ confirmCondition: true });

      expect(replayRes.status).toBe(200);
      expect(replayRes.body.idempotent).toBe(true);
      expect(replayRes.body.settlement.txHash).toBe(VALID_TX_HASH);
      expect(settleEquipmentDepositOnChain).not.toHaveBeenCalled();
    });

    it('enforces authorization and audit trail for damage/forfeit handling', async () => {
      // Unauthenticated -> 401
      const unauth = await request(app)
        .post('/equipment/rentals/er-1/return')
        .send({ confirmCondition: false, damageReason: 'Broken axle' });
      expect(unauth.status).toBe(401);

      // Renter cannot self-approve refund or forfeit -> 403
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      const renterAttempt = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(RENTER_WALLET, 'FARMER'))
        .send({ confirmCondition: true });
      expect(renterAttempt.status).toBe(403);
      expect(settleEquipmentDepositOnChain).not.toHaveBeenCalled();

      // Third party cannot forfeit -> 403
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      const strangerForfeit = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(STRANGER_WALLET, 'FARMER'))
        .send({ confirmCondition: false, damageReason: 'Broken axle' });
      expect(strangerForfeit.status).toBe(403);
      expect(settleEquipmentDepositOnChain).not.toHaveBeenCalled();

      // Forfeit without damageReason -> 400
      const missingReason = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .send({ confirmCondition: false });
      expect(missingReason.status).toBe(400);

      // Lister forfeit with damageReason -> auditable FORFEIT settlement to owner
      // Read once by the route (access check) and again by the settlement service.
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValueOnce(activeRental as any);
      vi.mocked(prisma.equipmentDepositSettlement.create).mockResolvedValueOnce({
        id: 'settle-forfeit-1',
        rentalId: 'er-1',
        action: 'FORFEIT',
        status: 'PENDING',
        recipientWallet: OWNER_WALLET,
        authorizedBy: ADMIN_WALLET,
        reason: 'Broken hydraulic pump',
      } as any);
      vi.mocked(settleEquipmentDepositOnChain).mockResolvedValueOnce({
        status: 'CONFIRMED',
        txHash: VALID_TX_HASH,
      });
      vi.mocked(prisma.equipmentDepositSettlement.update).mockResolvedValueOnce({
        id: 'settle-forfeit-1',
        rentalId: 'er-1',
        action: 'FORFEIT',
        status: 'CONFIRMED',
        recipientWallet: OWNER_WALLET,
        authorizedBy: ADMIN_WALLET,
        reason: 'Broken hydraulic pump',
        txHash: VALID_TX_HASH,
      } as any);
      vi.mocked(prisma.equipmentRental.update)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'FORFEIT_PENDING',
          depositRefunded: false,
        } as any)
        .mockResolvedValueOnce({
          ...activeRental,
          status: 'RETURNED',
          depositStatus: 'FORFEITED',
          depositRefunded: false,
          depositTxHash: VALID_TX_HASH,
          depositDecisionBy: ADMIN_WALLET,
          depositDecisionReason: 'Broken hydraulic pump',
        } as any);

      const forfeitRes = await request(app)
        .post('/equipment/rentals/er-1/return')
        .set('Authorization', bearer(OWNER_WALLET, 'FARMER'))
        .send({ confirmCondition: false, damageReason: 'Broken hydraulic pump' });

      expect(forfeitRes.status).toBe(200);
      expect(forfeitRes.body.rental.depositRefunded).toBe(false);
      expect(forfeitRes.body.rental.depositStatus).toBe('FORFEITED');
      expect(forfeitRes.body.rental.depositDecisionBy).toBe(ADMIN_WALLET);
      expect(forfeitRes.body.rental.depositDecisionReason).toBe('Broken hydraulic pump');
      expect(forfeitRes.body.settlement.action).toBe('FORFEIT');
      expect(forfeitRes.body.settlement.authorizedBy).toBe(ADMIN_WALLET);
      expect(forfeitRes.body.settlement.reason).toBe('Broken hydraulic pump');
      expect(settleEquipmentDepositOnChain).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'FORFEIT',
          recipientWallet: OWNER_WALLET,
        })
      );
    });

    it('GET /equipment/rentals/:id/deposit returns audit history to participants and rejects outsiders', async () => {
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValue({
        ...activeRental,
        status: 'RETURNED',
        depositStatus: 'FORFEITED',
        depositDecisionBy: OWNER_WALLET,
        depositDecisionReason: 'Cracked plow blade',
        depositTxHash: VALID_TX_HASH,
        depositSettlements: [
          {
            id: 'settle-forfeit-1',
            action: 'FORFEIT',
            status: 'CONFIRMED',
            authorizedBy: OWNER_WALLET,
            reason: 'Cracked plow blade',
            txHash: VALID_TX_HASH,
          },
        ],
      } as any);

      const renterView = await request(app)
        .get('/equipment/rentals/er-1/deposit')
        .set('Authorization', bearer(RENTER_WALLET, 'FARMER'));
      expect(renterView.status).toBe(200);
      expect(renterView.body.depositStatus).toBe('FORFEITED');
      expect(renterView.body.depositDecisionReason).toBe('Cracked plow blade');
      expect(renterView.body.settlements).toHaveLength(1);

      const strangerView = await request(app)
        .get('/equipment/rentals/er-1/deposit')
        .set('Authorization', bearer(STRANGER_WALLET, 'FARMER'));
      expect(strangerView.status).toBe(403);
    });
  });
});
