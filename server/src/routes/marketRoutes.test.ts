import request from 'supertest';
import express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/database.js', () => ({
  prisma: {
    buyerDemand: { findMany: vi.fn(), count: vi.fn() },
    location: { findMany: vi.fn() },
    profile: { findMany: vi.fn() },
  },
}));

const { prisma } = await import('../config/database.js');
const { default: marketRoutes } = await import('./marketRoutes.js');
const app = express();
app.use(marketRoutes);

const now = new Date();
const row = (o: object) => ({
  id: 'd1',
  buyerWallet: 'gb1',
  cropName: 'Maize',
  quantityWanted: '100',
  unit: 'kg',
  maxPricePerUnit: '2',
  currency: 'XLM',
  region: 'Lagos',
  neededBy: null,
  createdAt: now,
  ...o,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.buyerDemand.findMany).mockResolvedValue([
    row({}),
    row({ id: 'd2', buyerWallet: 'gb2', region: 'Abuja', quantityWanted: '50' }),
  ] as any);
  vi.mocked(prisma.buyerDemand.count).mockResolvedValue(2);
  vi.mocked(prisma.location.findMany).mockResolvedValue([
    { walletAddress: 'gb1', lat: 6.5, lng: 3.4 },
    { walletAddress: 'gb2', lat: 9, lng: 7.4 },
  ] as any);
  vi.mocked(prisma.profile.findMany).mockResolvedValue([
    { walletAddress: 'gb1', name: 'Ada' },
  ] as any);
});

describe('/market/* (#1134)', () => {
  it('GET /market/heatmap aggregates demand by region with 0..1 intensity', async () => {
    const res = await request(app).get('/market/heatmap');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { coordinates: [6.5, 3.4], intensity: 1, label: 'Lagos' },
      { coordinates: [9, 7.4], intensity: 0.5, label: 'Abuja' },
    ]);
  });

  it('GET /market/buyer-intents matches the BuyerIntent shape', async () => {
    const res = await request(app).get('/market/buyer-intents');
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      id: 'd1',
      buyer_name: 'Ada',
      product_name: 'Maize',
      quantity: '100',
      unit: 'kg',
      location: { region: 'Lagos', coordinates: [6.5, 3.4] },
    });
    expect(res.body[1].buyer_name).toBe('Buyer');
  });

  it('GET /market/trend returns one point per day', async () => {
    const res = await request(app).get('/market/trend?days=7');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(7);
    expect(res.body.at(-1)).toEqual({ date: now.toISOString().slice(0, 10), volume: 150 });
  });

  it('GET /market/demand returns DemandData', async () => {
    const res = await request(app).get('/market/demand');
    expect(res.status).toBe(200);
    expect(res.body.volume.total_volume).toBe('150');
    expect(res.body.intents).toHaveLength(2);
    expect(res.body.heatMap).toHaveLength(2);
    expect(res.body.trend).toHaveLength(30);
  });

  it('excludes private locations and coarsens public coordinates (#1516)', async () => {
    vi.mocked(prisma.location.findMany).mockResolvedValue([
      { walletAddress: 'gb1', lat: 6.54821, lng: 3.39184, is_public: true },
      { walletAddress: 'gb2', lat: 9.08211, lng: 7.49812, is_public: false },
    ] as any);

    const demandRes = await request(app).get('/market/demand');
    expect(demandRes.status).toBe(200);
    expect(prisma.location.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ is_public: true }),
      })
    );
    expect(demandRes.body.intents[0].location.coordinates).toEqual([6.5, 3.4]);
    expect(demandRes.body.intents[1].location.coordinates).toEqual([0, 0]);
    expect(demandRes.body.heatMap).toEqual([{ coordinates: [6.5, 3.4], intensity: 1, label: 'Lagos' }]);
  });

  it('aggregates demand beyond 1,000 rows without silent truncation (#1517)', async () => {
    const firstBatch = Array.from({ length: 1000 }, (_, i) =>
      row({ id: `batch1-${i}`, buyerWallet: 'gb1', quantityWanted: '2' })
    );
    const secondBatch = Array.from({ length: 250 }, (_, i) =>
      row({ id: `batch2-${i}`, buyerWallet: 'gb1', quantityWanted: '4' })
    );
    vi.mocked(prisma.buyerDemand.findMany).mockImplementation((async ({ skip = 0, take = 50 }: any) => {
      if (skip === 0 && take === 1000) return firstBatch as any;
      if (skip === 1000 && take === 1000) return secondBatch as any;
      return firstBatch.slice(skip, skip + take) as any;
    }) as never);
    vi.mocked(prisma.buyerDemand.count).mockResolvedValue(1250);

    const res = await request(app).get('/market/demand');
    expect(res.status).toBe(200);
    // 1000 * 2 + 250 * 4 = 3000 total volume across both pages
    expect(res.body.volume.total_volume).toBe('3000');
    expect(res.body.intents).toHaveLength(50);
    expect(res.body.intents_meta).toEqual({
      total: 1250,
      page: 1,
      limit: 50,
      truncated: true,
    });
    expect(res.body.trend.at(-1)).toEqual({ date: now.toISOString().slice(0, 10), volume: 3000 });
  });
});
