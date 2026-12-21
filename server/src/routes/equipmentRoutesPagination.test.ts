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
