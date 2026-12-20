import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../app.js';
import { prisma } from '../config/database.js';

vi.mock('../config/database.js', () => ({
  prisma: {
    equipmentListing: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    equipmentRental: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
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

    const res = await request(app).post('/equipment/listings').send({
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

    const res = await request(app).post('/equipment/rent').send({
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

    const wrongType = await request(app).post('/equipment/rent').send({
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
    const invalidDate = await request(app).post('/equipment/rent').send({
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

    const conflict = await request(app).post('/equipment/rent').send({
      listingId: 'el-1',
      renterWallet: 'G888888888',
      startDate: '2026-08-01',
      endDate: '2026-08-05',
    });
    expect(conflict.status).toBe(409);

    vi.mocked(prisma.equipmentRental.findFirst).mockResolvedValue(null as any);
    const adjacent = await request(app).post('/equipment/rent').send({
      listingId: 'el-1',
      renterWallet: 'G888888888',
      startDate: '2026-08-05',
      endDate: '2026-08-06',
    });
    expect(adjacent.status).toBe(201);
  });

  it('POST /equipment/rentals/:id/return confirms return and triggers deposit refund', async () => {
    vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValue({
      id: 'er-1',
      status: 'ACTIVE',
      depositAmount: 100.0,
      listing: { currency: 'XLM' },
    } as any);

    vi.mocked(prisma.equipmentRental.update).mockResolvedValue({
      id: 'er-1',
      status: 'RETURNED',
      depositRefunded: true,
    } as any);

    const res = await request(app)
      .post('/equipment/rentals/er-1/return')
      .send({ confirmCondition: true });

    expect(res.status).toBe(200);
    expect(res.body.rental.status).toBe('RETURNED');
    expect(res.body.rental.depositRefunded).toBe(true);
    expect(res.body.message).toContain('refunded');
  });
});

describe('Equipment listing pagination', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns an empty first page without a cursor header', async () => {
    vi.mocked(prisma.equipmentListing.findMany).mockResolvedValue([] as any);

    const res = await request(app).get('/equipment/listings');

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(res.headers['x-next-cursor']).toBeUndefined();
  });

  it('returns a bounded first page and a next cursor when more rows exist', async () => {
    vi.mocked(prisma.equipmentListing.findMany).mockResolvedValue([
      { id: 'el-3' },
      { id: 'el-2' },
      { id: 'el-1' },
    ] as any);

    const res = await request(app).get('/equipment/listings?limit=2');

    expect(res.status).toBe(200);
    expect(res.body.map((l: { id: string }) => l.id)).toEqual(['el-3', 'el-2']);
    expect(res.headers['x-next-cursor']).toBe('el-2');
    expect(prisma.equipmentListing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 3,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          rentals: {
            where: { status: 'ACTIVE' },
            select: { startDate: true, endDate: true },
          },
        },
      })
    );
  });

  it('continues from a cursor and omits the cursor header on the last page', async () => {
    vi.mocked(prisma.equipmentListing.findFirst).mockResolvedValue({ id: 'el-2' } as any);
    vi.mocked(prisma.equipmentListing.findMany).mockResolvedValue([{ id: 'el-1' }] as any);

    const res = await request(app).get('/equipment/listings?limit=2&cursor=el-2');

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 'el-1' }]);
    expect(res.headers['x-next-cursor']).toBeUndefined();
    expect(prisma.equipmentListing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: 'el-2' }, skip: 1 })
    );
  });

  it('rejects an unknown cursor and invalid limits with 400', async () => {
    vi.mocked(prisma.equipmentListing.findFirst).mockResolvedValue(null);

    const badCursor = await request(app).get('/equipment/listings?cursor=missing');
    const badLimit = await request(app).get('/equipment/listings?limit=abc');

    expect(badCursor.status).toBe(400);
    expect(badLimit.status).toBe(400);
    expect(prisma.equipmentListing.findMany).not.toHaveBeenCalled();
  });
});
