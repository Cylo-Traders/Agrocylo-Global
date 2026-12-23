import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../config/database.js';
import { returnEquipmentAndSettleDeposit } from '../services/equipmentRentalService.js';
import { handleServiceError } from '../http/errors.js';
import equipmentRoutes from './equipmentRoutes.js';

// Issue #1597: public listing payloads carry only active rental windows, while
// the renter and lister read private rental status through an authenticated
// view and can still drive the return action.

vi.mock('../config/database.js', () => ({
  prisma: {
    equipmentListing: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    equipmentRental: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
  },
}));

vi.mock('../services/equipmentRentalService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/equipmentRentalService.js')>()),
  returnEquipmentAndSettleDeposit: vi.fn(),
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
}));

const LISTER = 'GLISTERWALLET';
const RENTER = 'GRENTERWALLET';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(equipmentRoutes);
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) =>
    handleServiceError(err, req, res)
  );
  return app;
}

function rentalRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'er-1',
    listingId: 'el-1',
    renterWallet: RENTER,
    startDate: new Date('2027-01-01T00:00:00.000Z'),
    endDate: new Date('2027-01-05T00:00:00.000Z'),
    status: 'ACTIVE',
    depositAmount: '100',
    depositStatus: 'HELD',
    depositRefunded: false,
    listing: { ownerWallet: LISTER, title: 'Tractor', currency: 'XLM' },
    ...overrides,
  };
}

describe('public equipment listings (#1597)', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns only active rental windows without renter identities', async () => {
    vi.mocked(prisma.equipmentListing.findMany).mockResolvedValue([
      {
        id: 'el-1',
        ownerWallet: LISTER,
        title: 'Tractor',
        rentals: [{ startDate: '2027-01-01T00:00:00.000Z', endDate: '2027-01-05T00:00:00.000Z' }],
      },
    ] as any);

    const res = await request(makeApp()).get('/equipment/listings');

    expect(res.status).toBe(200);
    expect(prisma.equipmentListing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          rentals: { where: { status: 'ACTIVE' }, select: { startDate: true, endDate: true } },
        },
      })
    );
    expect(res.body[0].rentals).toEqual([
      { startDate: '2027-01-01T00:00:00.000Z', endDate: '2027-01-05T00:00:00.000Z' },
    ]);
    expect(JSON.stringify(res.body)).not.toContain(RENTER);
  });
});

describe('GET /equipment/rentals (#1597)', () => {
  beforeEach(() => vi.resetAllMocks());

  it('rejects anonymous callers', async () => {
    const res = await request(makeApp()).get('/equipment/rentals');
    expect(res.status).toBe(401);
    expect(prisma.equipmentRental.findMany).not.toHaveBeenCalled();
  });

  it('scopes the query to rentals the caller rented or listed', async () => {
    vi.mocked(prisma.equipmentRental.findMany).mockResolvedValue([] as any);

    const res = await request(makeApp())
      .get('/equipment/rentals?status=ACTIVE&listingId=el-1')
      .set('x-test-wallet', RENTER);

    expect(res.status).toBe(200);
    const args = vi.mocked(prisma.equipmentRental.findMany).mock.calls[0]![0] as any;
    expect(args.where).toEqual({
      OR: [
        { renterWallet: { equals: RENTER, mode: 'insensitive' } },
        { listing: { ownerWallet: { equals: RENTER, mode: 'insensitive' } } },
      ],
      status: 'ACTIVE',
      listingId: 'el-1',
    });
  });

  it('lets the lister see rental status and manage the return', async () => {
    vi.mocked(prisma.equipmentRental.findMany).mockResolvedValue([rentalRow()] as any);

    const res = await request(makeApp())
      .get('/equipment/rentals')
      .set('x-test-wallet', LISTER.toLowerCase());

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: 'er-1',
        listingId: 'el-1',
        renterWallet: RENTER,
        startDate: '2027-01-01T00:00:00.000Z',
        endDate: '2027-01-05T00:00:00.000Z',
        status: 'ACTIVE',
        depositAmount: '100',
        depositStatus: 'HELD',
        depositRefunded: false,
        listingTitle: 'Tractor',
        currency: 'XLM',
        role: 'LISTER',
        canReturn: true,
      },
    ]);
    expect(res.body[0]).not.toHaveProperty('listing');
  });

  it('shows the renter their rental status without a return action', async () => {
    vi.mocked(prisma.equipmentRental.findMany).mockResolvedValue([rentalRow()] as any);

    const res = await request(makeApp()).get('/equipment/rentals').set('x-test-wallet', RENTER);

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      id: 'er-1',
      status: 'ACTIVE',
      role: 'RENTER',
      canReturn: false,
    });
  });

  it('does not offer a return for rentals that are already returned', async () => {
    vi.mocked(prisma.equipmentRental.findMany).mockResolvedValue([
      rentalRow({ status: 'RETURNED', depositStatus: 'REFUNDED', depositRefunded: true }),
    ] as any);

    const res = await request(makeApp()).get('/equipment/rentals').set('x-test-wallet', LISTER);

    expect(res.body[0]).toMatchObject({ role: 'LISTER', canReturn: false });
  });

  it('rejects an unknown status filter', async () => {
    const res = await request(makeApp())
      .get('/equipment/rentals?status=LOST')
      .set('x-test-wallet', RENTER);
    expect(res.status).toBe(400);
    expect(prisma.equipmentRental.findMany).not.toHaveBeenCalled();
  });
});

describe('POST /equipment/rentals/:id/return (#1597)', () => {
  beforeEach(() => vi.resetAllMocks());

  it('lets the lister return a rental and forwards the settlement inputs', async () => {
    vi.mocked(prisma.equipmentRental.findUnique).mockResolvedValue(rentalRow() as any);
    vi.mocked(returnEquipmentAndSettleDeposit).mockResolvedValue({
      httpStatus: 200,
      rental: { id: 'er-1', status: 'RETURNED' },
      settlement: null,
      idempotent: false,
      retryable: false,
      message: 'Equipment returned successfully.',
    });

    const res = await request(makeApp())
      .post('/equipment/rentals/er-1/return')
      .set('x-test-wallet', LISTER)
      .set('idempotency-key', 'idem-1')
      .send({ confirmCondition: true });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      rental: { status: 'RETURNED' },
      message: 'Equipment returned successfully.',
    });
    expect(returnEquipmentAndSettleDeposit).toHaveBeenCalledWith({
      rentalId: 'er-1',
      callerWallet: LISTER,
      callerRole: undefined,
      confirmCondition: true,
      damageReason: undefined,
      idempotencyKey: 'idem-1',
      txHash: undefined,
      signedXdr: undefined,
      escrowOrderId: undefined,
    });
  });
});
