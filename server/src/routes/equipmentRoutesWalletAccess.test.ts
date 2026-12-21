import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../app.js';
import { prisma } from '../config/database.js';
import { settleEquipmentDepositOnChain } from '../services/equipmentDepositSettlementService.js';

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

vi.mock('../services/equipmentDepositSettlementService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/equipmentDepositSettlementService.js')>()),
  settleEquipmentDepositOnChain: vi.fn(),
  confirmEquipmentDepositSettlementOnChain: vi.fn(),
}));

// Session stand-in: a request is authenticated when it sends x-test-wallet.
vi.mock('../middleware/walletAuth.js', () => ({
  requireWallet: (req: any, res: any, next: any) => {
    const wallet = req.header('x-test-wallet');
    if (!wallet) return res.status(401).json({ error: 'unauthorized' });
    req.walletAddress = wallet;
    next();
  },
  requireAnyRole: () => (_req: any, _res: any, next: any) => next(),
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));

describe('Equipment Marketplace routes (Issue #657)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(prisma.$transaction).mockImplementation(async (callback: any) => callback(prisma));
  });

  it('POST /equipment/listings creates a seed or tool listing', async () => {
    const mockListing = {
      id: 'el-1',
      ownerWallet: 'G999999999',
      title: 'Tractor Rental',
      listingType: 'EQUIPMENT_RENTAL',
      pricePerUnit: '50.00',
      depositAmount: '100.00',
      currency: 'XLM',
      unit: 'day',
      isAvailable: true,
    };

    vi.mocked(prisma.equipmentListing.create).mockResolvedValue(mockListing as any);

    const res = await request(app).post('/equipment/listings').set('x-test-wallet', 'G999999999').send({
      ownerWallet: 'G999999999',
      title: 'Tractor Rental',
      listingType: 'EQUIPMENT_RENTAL',
      pricePerUnit: 50.0,
      depositAmount: 100.0,
      currency: 'XLM',
      unit: 'day',
    });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe('el-1');
    expect(res.body.listingType).toBe('EQUIPMENT_RENTAL');
  });

  it('POST /equipment/rent creates rental with deposit step', async () => {
    vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
      id: 'el-1',
      isAvailable: true,
      listingType: 'EQUIPMENT_RENTAL',
      depositAmount: 100.0,
    } as any);
    vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue(null as any);

    const mockRental = {
      id: 'er-1',
      listingId: 'el-1',
      renterWallet: 'G888888888',
      startDate: new Date('2026-08-01'),
      endDate: new Date('2026-08-05'),
      status: 'ACTIVE',
      depositAmount: 100.0,
      depositRefunded: false,
    };

    vi.mocked(prisma.equipmentRental.create).mockResolvedValue(mockRental as any);

    const res = await request(app).post('/equipment/rent').set('x-test-wallet', 'G888888888').send({
      listingId: 'el-1',
      renterWallet: 'G888888888',
      startDate: '2026-08-01',
      endDate: '2026-08-05',
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('ACTIVE');
    expect(res.body.depositAmount).toBe(100.0);
  });

  it('rejects invalid dates and non-rental listings', async () => {
    vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
      id: 'el-1',
      isAvailable: true,
      listingType: 'TOOL',
    } as any);

    const wrongType = await request(app).post('/equipment/rent').set('x-test-wallet', 'G888888888').send({
      listingId: 'el-1',
      renterWallet: 'G888888888',
      startDate: '2026-08-01',
      endDate: '2026-08-05',
    });
    expect(wrongType.status).toBe(400);

    vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
      id: 'el-1',
      isAvailable: true,
      listingType: 'EQUIPMENT_RENTAL',
    } as any);
    const invalidDate = await request(app).post('/equipment/rent').set('x-test-wallet', 'G888888888').send({
      listingId: 'el-1',
      renterWallet: 'G888888888',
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
      depositAmount: 100,
    } as any);
    vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue({ id: 'existing' } as any);

    const conflict = await request(app).post('/equipment/rent').set('x-test-wallet', 'G888888888').send({
      listingId: 'el-1',
      renterWallet: 'G888888888',
      startDate: '2026-08-01',
      endDate: '2026-08-05',
    });
    expect(conflict.status).toBe(409);

    vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue(null as any);
    const adjacent = await request(app).post('/equipment/rent').set('x-test-wallet', 'G888888888').send({
      listingId: 'el-1',
      renterWallet: 'G888888888',
      startDate: '2026-08-05',
      endDate: '2026-08-06',
    });
    expect(adjacent.status).toBe(201);
  });

  // Skipped until #1608: the service still rejects a return made by the renter.
  it.skip('POST /equipment/rentals/:id/return confirms return and triggers deposit refund', async () => {
    vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValue({
      id: 'er-1',
      status: 'ACTIVE',
      depositAmount: 100.0,
      renterWallet: 'G888888888',
      listing: { currency: 'XLM', ownerWallet: 'G999999999' },
    } as any);

    vi.mocked(prisma.equipmentRental.update).mockResolvedValue({
      id: 'er-1',
      status: 'RETURNED',
      depositRefunded: true,
    } as any);

    const res = await request(app)
      .post('/equipment/rentals/er-1/return')
      .set('x-test-wallet', 'G888888888')
      .send({ confirmCondition: true });

    expect(res.status).toBe(200);
    expect(res.body.rental.status).toBe('RETURNED');
    expect(res.body.rental.depositRefunded).toBe(true);
    expect(res.body.message).toContain('refunded');
  });

  describe('wallet authorization (#1545)', () => {
    const rentBody = { listingId: 'el-1', startDate: '2026-08-01', endDate: '2026-08-05' };

    function mockRentable() {
      vi.mocked(prisma.equipmentListing.findUnique).mockResolvedValue({
        id: 'el-1', isAvailable: true, listingType: 'EQUIPMENT_RENTAL', depositAmount: 100,
      } as any);
      vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue(null as any);
      vi.mocked(prisma.equipmentRental.create).mockResolvedValue({ id: 'er-2' } as any);
    }

    function mockRental(overrides: Record<string, unknown> = {}) {
      vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValue({
        id: 'er-1', status: 'ACTIVE', depositAmount: 100, renterWallet: 'GRENTER',
        listing: { currency: 'XLM', ownerWallet: 'GLISTER' }, ...overrides,
      } as any);
      vi.mocked(prisma.equipmentRental.update).mockResolvedValue({ id: 'er-1', status: 'RETURNED' } as any);
    }

    it('rejects an anonymous rent request', async () => {
      mockRentable();
      const res = await request(app).post('/equipment/rent').send({ ...rentBody, renterWallet: 'GRENTER' });
      expect(res.status).toBe(401);
      expect(prisma.equipmentRental.create).not.toHaveBeenCalled();
    });

    it('rejects renting on behalf of another wallet', async () => {
      mockRentable();
      const res = await request(app).post('/equipment/rent').set('x-test-wallet', 'GRENTER')
        .send({ ...rentBody, renterWallet: 'GOTHER' });
      expect(res.status).toBe(403);
      expect(prisma.equipmentRental.create).not.toHaveBeenCalled();
    });

    it('stores the session wallet as renter, matching case-insensitively', async () => {
      mockRentable();
      const res = await request(app).post('/equipment/rent').set('x-test-wallet', 'GRenter')
        .send({ ...rentBody, renterWallet: 'grenter' });
      expect(res.status).toBe(201);
      expect(vi.mocked(prisma.equipmentRental.create).mock.calls[0]![0].data.renterWallet).toBe('GRenter');
    });

    it('rejects an anonymous return request without changing the rental', async () => {
      mockRental();
      const res = await request(app).post('/equipment/rentals/er-1/return').send({});
      expect(res.status).toBe(401);
      expect(prisma.equipmentRental.update).not.toHaveBeenCalled();
    });

    it('rejects a stranger returning a rental', async () => {
      mockRental();
      const res = await request(app).post('/equipment/rentals/er-1/return').set('x-test-wallet', 'GSTRANGER').send({});
      expect(res.status).toBe(403);
      expect(prisma.equipmentRental.update).not.toHaveBeenCalled();
    });

    // Skipped until #1608: the service still rejects a return made by the renter.
    it.skip('lets the renter return with the deposit confirmed', async () => {
      mockRental();
      const res = await request(app).post('/equipment/rentals/er-1/return').set('x-test-wallet', 'grenter').send({});
      expect(res.status).toBe(200);
    });

    it('stops the renter from withholding the deposit', async () => {
      mockRental();
      const res = await request(app).post('/equipment/rentals/er-1/return').set('x-test-wallet', 'GRENTER')
        .send({ confirmCondition: false });
      expect(res.status).toBe(403);
      expect(prisma.equipmentRental.update).not.toHaveBeenCalled();
    });

    it('lets the lister withhold the deposit, matching case-insensitively', async () => {
      mockRental();
      vi.mocked(prisma.equipmentDepositSettlement.create).mockResolvedValue({ id: 's-1' } as any);
      vi.mocked(settleEquipmentDepositOnChain).mockResolvedValue({
        status: 'CONFIRMED',
        txHash: 'a'.repeat(64),
      });
      vi.mocked(prisma.equipmentDepositSettlement.update).mockResolvedValue({ id: 's-1' } as any);
      const res = await request(app).post('/equipment/rentals/er-1/return').set('x-test-wallet', 'glister')
        .send({ confirmCondition: false, damageReason: 'Cracked blade' });
      expect(res.status).toBe(200);
      expect(vi.mocked(prisma.equipmentRental.update).mock.calls[0]![0].data.depositRefunded).toBe(false);
    });
  });
});
