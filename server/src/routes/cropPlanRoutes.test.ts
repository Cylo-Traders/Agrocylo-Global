import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../app.js';
import { prisma } from '../config/database.js';

const { JWT_SECRET } = vi.hoisted(() => ({ JWT_SECRET: 'test-secret-at-least-32-chars-long!!' }));

vi.mock('../config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/index.js')>();
  return { ...actual, config: { ...actual.config, jwtSecret: JWT_SECRET } };
});

vi.mock('../config/database.js', () => ({
  prisma: {
    cropPlan: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    notification: {
      create: vi.fn(),
    },
    $transaction: vi.fn(),
  },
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

describe('CropPlan routes (Issue #658)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(prisma.$transaction).mockImplementation(async (callback: any) => callback(prisma));
  });

  it('POST /crop-plans creates a crop plan when valid dates are provided', async () => {
    const mockPlan = {
      id: 'cp-123',
      farmerWallet: 'G1234567890',
      cropName: 'Cassava',
      plantedDate: new Date('2026-01-01'),
      expectedHarvestStart: new Date('2026-06-01'),
      expectedHarvestEnd: new Date('2026-06-30'),
      expectedVolume: 500,
      unit: 'kg',
      region: 'South-East',
      reminderDaysBefore: 7,
      reminderSent: false,
    };

    vi.mocked(prisma.cropPlan.create).mockResolvedValue(mockPlan as any);

    const res = await request(app).post('/crop-plans').set('x-test-wallet', 'G1234567890').send({
      farmerWallet: 'G1234567890',
      cropName: 'Cassava',
      plantedDate: '2026-01-01',
      expectedHarvestStart: '2026-06-01',
      expectedHarvestEnd: '2026-06-30',
      expectedVolume: 500,
      unit: 'kg',
      region: 'South-East',
    });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe('cp-123');
    expect(res.body.cropName).toBe('Cassava');
  });

  it('POST /crop-plans returns 400 when plantedDate is after expectedHarvestStart', async () => {
    const res = await request(app).post('/crop-plans').set('x-test-wallet', 'G1234567890').send({
      farmerWallet: 'G1234567890',
      cropName: 'Maize',
      plantedDate: '2026-07-01',
      expectedHarvestStart: '2026-06-01',
      expectedHarvestEnd: '2026-06-30',
    });

    expect(res.status).toBe(400);
    expect(res.body.detail).toContain('Planted date cannot be after expected harvest start date');
  });

  it('GET /crop-plans/aggregate returns non-PII aggregated harvest volume for buyers', async () => {
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue([
      {
        cropName: 'Maize',
        farmerWallet: 'G1',
        expectedVolume: 1000,
        unit: 'kg',
        region: 'North',
        expectedHarvestStart: new Date('2026-08-01'),
        expectedHarvestEnd: new Date('2026-08-31'),
      },
      {
        cropName: 'Maize',
        farmerWallet: 'G2',
        expectedVolume: 500,
        unit: 'kg',
        region: 'North',
        expectedHarvestStart: new Date('2026-08-15'),
        expectedHarvestEnd: new Date('2026-08-31'),
      },
      { farmerWallet: 'G3', cropName: 'Maize', expectedVolume: 100, unit: 'kg', region: 'North' },
    ] as any);

    const res = await request(app).get('/crop-plans/aggregate?region=North&month=8&year=2026');

    expect(res.status).toBe(200);
    expect(res.body.region).toBe('North');
    expect(res.body.aggregates).toHaveLength(1);
    expect(res.body.aggregates[0].totalExpectedVolume).toBe(1600);
    expect(res.body.aggregates[0].planCount).toBe(3);
  });

  it('POST /crop-plans/:id/reminder triggers harvest reminder when N days before harvest', async () => {
    const harvestDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000); // 5 days from now
    vi.mocked(prisma.cropPlan.findUnique).mockResolvedValue({
      id: 'cp-123',
      farmerWallet: 'G1234567890',
      cropName: 'Yams',
      expectedHarvestStart: harvestDate,
      reminderDaysBefore: 7,
      reminderSent: false,
    } as any);

    vi.mocked(prisma.cropPlan.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.notification.create).mockResolvedValue({} as any);

    const res = await request(app)
      .post('/crop-plans/cp-123/reminder')
      .set('x-test-wallet', 'G1234567890');

    expect(res.status).toBe(200);
    expect(res.body.reminderTriggered).toBe(true);
    expect(prisma.cropPlan.updateMany).toHaveBeenCalledWith({
      where: { id: 'cp-123', reminderSent: false },
      data: { reminderSent: true },
    });
    expect(res.body.reminderStatus).toBe('sent');
  });

  describe('input validation (#1551)', () => {
    const base = {
      farmerWallet: 'G1234567890', cropName: 'Cassava', plantedDate: '2026-01-01',
      expectedHarvestStart: '2026-06-01', expectedHarvestEnd: '2026-06-30',
    };
    const post = (body: Record<string, unknown>) =>
      request(app).post('/crop-plans').set('x-test-wallet', 'G1234567890').send({ ...base, ...body });

    it.each(['12kg', '1e9', 'Infinity', '-5', '0', 'NaN'])('rejects expectedVolume %s', async (volume) => {
      const res = await post({ expectedVolume: volume });
      expect(res.status).toBe(400);
      expect(prisma.cropPlan.create).not.toHaveBeenCalled();
    });

    it('rejects a reminder interval outside 0-365 days', async () => {
      expect((await post({ reminderDaysBefore: 400 })).status).toBe(400);
      expect((await post({ reminderDaysBefore: -1 })).status).toBe(400);
      expect((await post({ reminderDaysBefore: 2.5 })).status).toBe(400);
      expect(prisma.cropPlan.create).not.toHaveBeenCalled();
    });

    it('keeps the default reminder interval when the field is omitted', async () => {
      vi.mocked(prisma.cropPlan.create).mockResolvedValue({ id: 'cp-9' } as any);
      expect((await post({ expectedVolume: '12.5' })).status).toBe(201);
      const data = vi.mocked(prisma.cropPlan.create).mock.calls[0]![0]!.data as any;
      expect(data.reminderDaysBefore).toBe(7);
      expect(data.expectedVolume).toBe(12.5);
    });

    it('rejects month 13 and years out of range on the aggregate', async () => {
      expect((await request(app).get('/crop-plans/aggregate?month=13&year=2026')).status).toBe(400);
      expect((await request(app).get('/crop-plans/aggregate?month=6&year=99999')).status).toBe(400);
      expect((await request(app).get('/crop-plans/aggregate?month=6')).status).toBe(400);
      expect(prisma.cropPlan.findMany).not.toHaveBeenCalled();
    });

    it('filters December correctly at the year boundary', async () => {
      vi.mocked(prisma.cropPlan.findMany).mockResolvedValue([] as any);
      expect((await request(app).get('/crop-plans/aggregate?month=12&year=2026')).status).toBe(200);
      const where = vi.mocked(prisma.cropPlan.findMany).mock.calls[0]![0]!.where as any;
      expect(where.expectedHarvestStart.gte).toEqual(new Date(2026, 11, 1));
      expect(where.expectedHarvestStart.lte.getDate()).toBe(31);
    });
  });

  it('keeps two regions with the same crop and unit separate (#1552)', async () => {
    const plan = (farmerWallet: string, region: string, expectedVolume: number) => ({
      farmerWallet, cropName: 'Maize', expectedVolume, unit: 'kg', region,
    });
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue([
      plan('G1', 'North', 40), plan('G2', 'North', 30), plan('G3', 'North', 30),
      plan('G4', 'South', 100), plan('G5', 'South', 50), plan('G6', 'South', 50),
    ] as any);
    const res = await request(app).get('/crop-plans/aggregate');
    expect(res.status).toBe(200);
    expect(res.body.aggregates).toHaveLength(2);
    const byRegion = Object.fromEntries(res.body.aggregates.map((a: any) => [a.region, a.totalExpectedVolume]));
    expect(byRegion).toEqual({ North: 100, South: 200 });
  });
});

describe('input validation string fields (#1615)', () => {
    const base = {
      farmerWallet: 'G1234567890', cropName: 'Cassava', plantedDate: '2026-01-01',
      expectedHarvestStart: '2026-06-01', expectedHarvestEnd: '2026-06-30'
    };
    const post = (body) =>
      request(app).post(/crop-plans).set('x-test-wallet', G1234567890).send({ ...base, ...body });

    it(rejects

describe('aggregate privacy threshold (#1605)', () => {
  const plan = (farmerWallet: string) => ({
    farmerWallet, cropName: 'Cassava', expectedVolume: 10, unit: 'kg', region: 'East',
  });

  it.each([
    ['one farmer with many plans', ['G1', 'G1', 'G1', 'g1']],
    ['two farmers', ['G1', 'G1', 'G2']],
  ])('withholds a group made of %s', async (_label, wallets) => {
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue(wallets.map(plan) as any);
    const res = await request(app).get('/crop-plans/aggregate');
    expect(res.body.aggregates).toEqual([]);
  });

  it('publishes a group of three farmers without their wallets', async () => {
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue(['G1', 'G2', 'G3', 'G3'].map(plan) as any);
    const res = await request(app).get('/crop-plans/aggregate');
    expect(res.body.aggregates).toEqual([
      { cropName: 'Cassava', totalExpectedVolume: 40, unit: 'kg', region: 'East', planCount: 4 },
    ]);
  });
});
