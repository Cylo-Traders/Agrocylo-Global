import request from 'supertest';
import jwt from 'jsonwebtoken';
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

const OWNER = 'G1234567890';
const sessionAs = (walletAddress: string) =>
  `Bearer ${jwt.sign({ walletAddress, role: 'FARMER' }, JWT_SECRET)}`;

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

    const res = await request(app).post('/crop-plans').send({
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
    const res = await request(app).post('/crop-plans').send({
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
        expectedVolume: 1000,
        unit: 'kg',
        region: 'North',
        expectedHarvestStart: new Date('2026-08-01'),
        expectedHarvestEnd: new Date('2026-08-31'),
      },
      {
        cropName: 'Maize',
        expectedVolume: 500,
        unit: 'kg',
        region: 'North',
        expectedHarvestStart: new Date('2026-08-15'),
        expectedHarvestEnd: new Date('2026-08-31'),
      },
    ] as any);

    const res = await request(app).get('/crop-plans/aggregate?region=North&month=8&year=2026');

    expect(res.status).toBe(200);
    expect(res.body.region).toBe('North');
    expect(res.body.aggregates).toHaveLength(1);
    expect(res.body.aggregates[0].totalExpectedVolume).toBe(1500);
    expect(res.body.aggregates[0].planCount).toBe(2);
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
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(200);
    expect(res.body.reminderTriggered).toBe(true);
    expect(prisma.cropPlan.updateMany).toHaveBeenCalledWith({
      where: { id: 'cp-123', reminderSent: false },
      data: { reminderSent: true },
    });
    expect(res.body.reminderStatus).toBe('sent');
  });
  it('GET /crop-plans rejects anonymous callers without reading any plan', async () => {
    const res = await request(app).get('/crop-plans');

    expect(res.status).toBe(401);
    expect(prisma.cropPlan.findMany).not.toHaveBeenCalled();
  });

  it('GET /crop-plans scopes the listing to the session wallet', async () => {
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue([] as any);

    const res = await request(app)
      .get('/crop-plans')
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(200);
    expect(prisma.cropPlan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { farmerWallet: OWNER } })
    );
  });

  it('GET /crop-plans refuses a farmerWallet query that names another wallet', async () => {
    const res = await request(app)
      .get('/crop-plans?farmerWallet=GOTHER')
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(403);
    expect(prisma.cropPlan.findMany).not.toHaveBeenCalled();
  });

  it('GET /crop-plans returns an empty first page without a cursor header', async () => {
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue([] as any);

    const res = await request(app).get('/crop-plans').set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(res.headers['x-next-cursor']).toBeUndefined();
  });

  it('GET /crop-plans returns a bounded first page and a next cursor when more rows exist', async () => {
    const rows = [
      { id: 'cp-1', farmerWallet: OWNER, expectedHarvestStart: new Date('2026-06-01') },
      { id: 'cp-2', farmerWallet: OWNER, expectedHarvestStart: new Date('2026-06-01') },
      { id: 'cp-3', farmerWallet: OWNER, expectedHarvestStart: new Date('2026-07-01') },
    ];
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue(rows as any);

    const res = await request(app)
      .get('/crop-plans?limit=2')
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual(['cp-1', 'cp-2']);
    expect(res.headers['x-next-cursor']).toBe('cp-2');
    expect(prisma.cropPlan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 3,
        orderBy: [{ expectedHarvestStart: 'asc' }, { id: 'asc' }],
      })
    );
  });

  it('GET /crop-plans continues from a cursor the caller owns', async () => {
    vi.mocked(prisma.cropPlan.findFirst).mockResolvedValue({ id: 'cp-2' } as any);
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue([{ id: 'cp-3' }] as any);

    const res = await request(app)
      .get('/crop-plans?limit=2&cursor=cp-2')
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 'cp-3' }]);
    expect(res.headers['x-next-cursor']).toBeUndefined();
    expect(prisma.cropPlan.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { farmerWallet: OWNER, id: 'cp-2' } })
    );
    expect(prisma.cropPlan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: 'cp-2' }, skip: 1 })
    );
  });

  it('GET /crop-plans rejects a cursor that is not in the caller listing', async () => {
    vi.mocked(prisma.cropPlan.findFirst).mockResolvedValue(null);

    const res = await request(app)
      .get('/crop-plans?cursor=cp-of-someone-else')
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(400);
    expect(prisma.cropPlan.findMany).not.toHaveBeenCalled();
  });

  it('GET /crop-plans rejects out-of-range limits with 400', async () => {
    const tooBig = await request(app)
      .get('/crop-plans?limit=101')
      .set('Authorization', sessionAs(OWNER));
    const zero = await request(app)
      .get('/crop-plans?limit=0')
      .set('Authorization', sessionAs(OWNER));

    expect(tooBig.status).toBe(400);
    expect(zero.status).toBe(400);
  });

  it('GET /crop-plans/aggregate withholds groups too small to hide a single farmer', async () => {
    vi.mocked(prisma.cropPlan.findMany).mockResolvedValue([
      {
        cropName: 'Yams',
        expectedVolume: 300,
        unit: 'kg',
        region: 'West',
        expectedHarvestStart: new Date('2026-09-01'),
        expectedHarvestEnd: new Date('2026-09-30'),
      },
    ] as any);

    const res = await request(app).get('/crop-plans/aggregate?region=West');

    expect(res.status).toBe(200);
    expect(res.body.aggregates).toEqual([]);
  });

  it('POST /crop-plans/:id/reminder rejects anonymous callers without consuming the reminder', async () => {
    const res = await request(app).post('/crop-plans/cp-123/reminder');

    expect(res.status).toBe(401);
    expect(prisma.cropPlan.updateMany).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('POST /crop-plans/:id/reminder rejects a non-owner without consuming the reminder', async () => {
    vi.mocked(prisma.cropPlan.findUnique).mockResolvedValue({
      id: 'cp-123',
      farmerWallet: OWNER,
      cropName: 'Yams',
      expectedHarvestStart: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      reminderDaysBefore: 7,
      reminderSent: false,
    } as any);

    const res = await request(app)
      .post('/crop-plans/cp-123/reminder')
      .set('Authorization', sessionAs('GATTACKER'));

    expect(res.status).toBe(403);
    expect(prisma.cropPlan.updateMany).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('POST /crop-plans/:id/reminder does nothing when the harvest is not yet due', async () => {
    vi.mocked(prisma.cropPlan.findUnique).mockResolvedValue({
      id: 'cp-123',
      farmerWallet: OWNER,
      cropName: 'Yams',
      expectedHarvestStart: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
      reminderDaysBefore: 7,
      reminderSent: false,
    } as any);

    const res = await request(app)
      .post('/crop-plans/cp-123/reminder')
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(200);
    expect(res.body.reminderTriggered).toBe(false);
    expect(res.body.reminderStatus).toBe('pending');
    expect(prisma.cropPlan.updateMany).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('POST /crop-plans/:id/reminder reports already-sent without a second notification', async () => {
    vi.mocked(prisma.cropPlan.findUnique).mockResolvedValue({
      id: 'cp-123',
      farmerWallet: OWNER,
      cropName: 'Yams',
      expectedHarvestStart: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      reminderDaysBefore: 7,
      reminderSent: true,
    } as any);

    const res = await request(app)
      .post('/crop-plans/cp-123/reminder')
      .set('Authorization', sessionAs(OWNER));

    expect(res.status).toBe(200);
    expect(res.body.reminderStatus).toBe('already-sent');
    expect(prisma.cropPlan.updateMany).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });
});
