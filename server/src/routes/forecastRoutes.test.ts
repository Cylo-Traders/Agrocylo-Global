import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { priceHistoryFindMany, cropPlanFindMany } = vi.hoisted(() => ({
  priceHistoryFindMany: vi.fn(),
  cropPlanFindMany: vi.fn(),
}));

vi.mock('../config/database.js', () => ({
  prisma: {
    priceHistory: { findMany: priceHistoryFindMany },
    cropPlan: { findMany: cropPlanFindMany },
  },
}));

vi.mock('../middleware/walletAuth.js', () => ({
  requireWallet: (req: express.Request & { walletAddress?: string }, _res: express.Response, next: express.NextFunction) => {
    req.walletAddress = 'GFARMER123';
    next();
  },
}));

const { default: forecastRoutes } = await import('./forecastRoutes.js');

const app = express();
app.use(forecastRoutes);

describe('GET /forecast/observations (#1662)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    priceHistoryFindMany.mockResolvedValue([]);
    cropPlanFindMany.mockResolvedValue([]);
  });

  it('scopes cropPlan query to the selected crop and region and returns crop/region metadata', async () => {
    cropPlanFindMany.mockResolvedValue([
      {
        cropName: 'Maize',
        expectedHarvestStart: new Date('2026-06-15T00:00:00.000Z'),
        expectedVolume: 450,
        unit: 'kg',
        region: 'Rift Valley',
        createdAt: new Date('2026-01-10T00:00:00.000Z'),
      },
    ]);

    const res = await request(app).get('/forecast/observations?crop=Maize&region=Rift%20Valley');

    expect(res.status).toBe(200);
    expect(cropPlanFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          farmerWallet: 'GFARMER123',
          cropName: { equals: 'Maize', mode: 'insensitive' },
          region: { equals: 'Rift Valley', mode: 'insensitive' },
        },
      }),
    );
    expect(res.body.yieldEstimates).toEqual([
      {
        season: 'Maize 2026 Q2',
        crop: 'Maize',
        region: 'Rift Valley',
        estimated: 450,
        actual: null,
        observedAt: '2026-01-10T00:00:00.000Z',
        source: 'crop_plan',
      },
    ]);
  });

  it('omits crop/region filters on cropPlan query when query params are not supplied', async () => {
    const res = await request(app).get('/forecast/observations');

    expect(res.status).toBe(200);
    expect(cropPlanFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          farmerWallet: 'GFARMER123',
        },
      }),
    );
  });
});
