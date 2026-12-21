import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const BUYER = `G${'A'.repeat(55)}`;
const FARMER = `G${'B'.repeat(55)}`;
const OTHER = `G${'C'.repeat(55)}`;
const CAMPAIGN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type Row = ReturnType<typeof makeOrder>;
type Where = {
  buyerAddress?: string;
  campaign?: { farmerAddress: string };
  OR?: [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }];
};

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock('../db/client.js', () => ({ prisma: { order: { findMany } } }));
vi.mock('../middleware/walletAuth.js', () => ({
  requireWallet: (req: any, _res: unknown, next: () => void) => {
    req.walletAddress = req.headers['x-wallet'];
    next();
  },
}));
vi.mock('../middleware/rateLimit.js', () => ({
  writeLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import router from './orders.js';

const app = express().use(router);

function makeOrder(n: number, buyerAddress: string, farmerAddress: string) {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    onChainId: String(n),
    campaignId: CAMPAIGN,
    buyerAddress,
    amount: '10',
    status: 'PENDING',
    ledger: n,
    txHash: null,
    // Pairs share a timestamp so page boundaries land inside ties.
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(n / 2))),
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
    campaign: { farmerAddress, tokenAddress: FARMER, onChainId: '1' },
  };
}

let rows: Row[] = [];

beforeEach(() => {
  rows = [
    ...[1, 2, 3, 4, 5].map((n) => makeOrder(n, BUYER, FARMER)),
    makeOrder(6, OTHER, OTHER),
  ];
  findMany.mockReset();
  // Evaluates the subset of Prisma filtering and ordering the route uses.
  findMany.mockImplementation(
    async ({ where, take }: { where: Where; take: number }) =>
      rows
        .filter(
          (r) =>
            (!where.buyerAddress || r.buyerAddress === where.buyerAddress) &&
            (!where.campaign ||
              r.campaign.farmerAddress === where.campaign.farmerAddress) &&
            (!where.OR ||
              r.createdAt < where.OR[0].createdAt.lt ||
              (+r.createdAt === +where.OR[1].createdAt &&
                r.id < where.OR[1].id.lt)),
        )
        .sort((a, b) => +b.createdAt - +a.createdAt || b.id.localeCompare(a.id))
        .slice(0, take),
  );
});

const list = (wallet: string, query: object) =>
  request(app).get('/orders').set('x-wallet', wallet).query(query);

describe.each([
  ['buyerAddress', BUYER],
  ['farmerAddress', FARMER],
])('GET /orders pagination by %s', (key, wallet) => {
  it('walks every page once, in stable order', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await list(wallet, {
        [key]: wallet,
        limit: '2',
        ...(cursor && { cursor }),
      });
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...res.body.items.map((o: Row) => o.onChainId));
      cursor = res.body.nextCursor;
    } while (cursor);

    expect(seen).toEqual(['5', '4', '3', '2', '1']);
  });

  it('defaults to a page of 20', async () => {
    rows = Array.from({ length: 25 }, (_, n) => makeOrder(n, BUYER, FARMER));
    const res = await list(wallet, { [key]: wallet });
    expect(res.body.items).toHaveLength(20);
    expect(res.body.nextCursor).toEqual(expect.any(String));
  });

  it('denies another wallet, with or without a cursor', async () => {
    const first = await list(wallet, { [key]: wallet, limit: '2' });
    for (const extra of [{}, { cursor: first.body.nextCursor }]) {
      const res = await list(OTHER, { [key]: wallet, ...extra });
      expect(res.status).toBe(403);
    }
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('keeps a reused cursor scoped to the caller', async () => {
    const first = await list(wallet, { [key]: wallet, limit: '1' });
    const res = await list(OTHER, {
      [key]: OTHER,
      cursor: first.body.nextCursor,
    });
    const ids = res.body.items.map((o: Row) => o.onChainId);
    expect(ids.every((id: string) => id === '6')).toBe(true);
  });

  it.each([{ limit: '0' }, { limit: '101' }, { cursor: 'garbage' }])(
    'rejects %o',
    async (bad) => {
      const res = await list(wallet, { [key]: wallet, ...bad });
      expect(res.status).toBe(400);
    },
  );
});
