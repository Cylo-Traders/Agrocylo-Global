import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/database.js', () => ({
  prisma: { location: { upsert: vi.fn(), update: vi.fn(), findMany: vi.fn(), count: vi.fn() } },
}));

const { prisma } = await import('../config/database.js');
const { setLocation, updateLocation, getFarmerLocations } = await import('./locationService.js');

const bad = expect.objectContaining({ status: 400 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.location.findMany).mockResolvedValue([]);
  vi.mocked(prisma.location.count).mockResolvedValue(0);
});

describe('location validation (#1136)', () => {
  it.each([
    { lat: 0, lng: 0 },
    { latitude: 0, longitude: 0 },
  ])('setLocation rejects (0,0): %j', async (b) => {
    await expect(setLocation('w', b)).rejects.toThrow(bad);
    expect(prisma.location.upsert).not.toHaveBeenCalled();
  });

  it('setLocation accepts a single zero coordinate', async () => {
    await setLocation('w', { lat: 0, lng: 3.4 });
    expect(prisma.location.upsert).toHaveBeenCalledOnce();
  });

  it('updateLocation rejects (0,0) and lone coordinates', async () => {
    await expect(updateLocation('w', 'w', { lat: 0, lng: 0 })).rejects.toThrow(bad);
    await expect(updateLocation('w', 'w', { lat: 5 })).rejects.toThrow(bad);
    expect(prisma.location.update).not.toHaveBeenCalled();
  });

  it('updateLocation allows non-coordinate updates', async () => {
    await updateLocation('w', 'w', { city: 'Abuja' });
    expect(prisma.location.update).toHaveBeenCalledOnce();
  });

  it.each([{ radius: '10' }, { lat: '6', radius: '10' }, { lat: '6', lng: '3' }])(
    'proximity query rejects partial origin/radius: %j',
    async (q) => {
      await expect(getFarmerLocations(q)).rejects.toThrow(bad);
    }
  );

  it('proximity query accepts all three or none', async () => {
    await expect(getFarmerLocations({ lat: '6', lng: '3', radius: '10' })).resolves.toBeDefined();
    await expect(getFarmerLocations({})).resolves.toBeDefined();
  });

  it('defaults to public FARMER/SELLER profiles and excludes buyers and private rows (#1513)', async () => {
    vi.mocked(prisma.location.findMany).mockResolvedValue([
      {
        walletAddress: 'gfarmer1',
        lat: 6.5,
        lng: 3.3,
        city: 'Lagos',
        country: 'NG',
        is_public: true,
        profile: { name: 'Ada Farm', role: 'FARMER', avatar_url: null, bio: null },
      },
      {
        walletAddress: 'gseller1',
        lat: 7.4,
        lng: 3.9,
        city: 'Ibadan',
        country: 'NG',
        is_public: true,
        profile: { name: 'Bola Market', role: 'SELLER', avatar_url: null, bio: null },
      },
      {
        walletAddress: 'gbuyer1',
        lat: 9.0,
        lng: 7.4,
        city: 'Abuja',
        country: 'NG',
        is_public: true,
        profile: { name: 'Buyer One', role: 'BUYER', avatar_url: null, bio: null },
      },
      {
        walletAddress: 'gprivate1',
        lat: 8.5,
        lng: 4.5,
        city: 'Ilorin',
        country: 'NG',
        is_public: false,
        profile: { name: 'Hidden Farm', role: 'FARMER', avatar_url: null, bio: null },
      },
    ] as never);

    const res = await getFarmerLocations({});

    expect(prisma.location.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          is_public: true,
          profile: { role: { in: ['FARMER', 'farmer', 'SELLER', 'seller'] } },
        }),
      })
    );
    expect(res.farmers.map((f) => f.wallet_address)).toEqual(['gfarmer1', 'gseller1']);
  });

  it('accepts explicit role=FARMER or role=SELLER and rejects role=BUYER (#1513)', async () => {
    await expect(getFarmerLocations({ role: 'BUYER' })).rejects.toThrow(bad);
    await expect(getFarmerLocations({ role: 'farmer' })).resolves.toBeDefined();
    expect(prisma.location.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          is_public: true,
          profile: { role: { in: ['FARMER', 'farmer'] } },
        }),
      })
    );
  });
});

describe('location pagination (#1518)', () => {
  it('uses bounded DB skip/take and deterministic orderBy for directory requests', async () => {
    vi.mocked(prisma.location.count).mockResolvedValueOnce(5);
    vi.mocked(prisma.location.findMany).mockResolvedValueOnce([
      {
        walletAddress: 'w3',
        lat: 6.5,
        lng: 3.3,
        city: 'Lagos',
        country: 'NG',
        profile: { name: 'Farmer 3', role: 'FARMER', avatar_url: null, bio: null },
      },
      {
        walletAddress: 'w4',
        lat: 6.6,
        lng: 3.4,
        city: 'Lagos',
        country: 'NG',
        profile: { name: 'Farmer 4', role: 'FARMER', avatar_url: null, bio: null },
      },
    ] as never);

    const res = await getFarmerLocations({ page: '2', limit: '2' });

    const where = {
      is_public: true,
      profile: { role: { in: ['FARMER', 'farmer', 'SELLER', 'seller'] } },
    };
    expect(prisma.location.count).toHaveBeenCalledWith({ where });
    expect(prisma.location.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where,
        orderBy: { walletAddress: 'asc' },
        skip: 2,
        take: 2,
      })
    );
    expect(res.farmers.map((f) => f.wallet_address)).toEqual(['w3', 'w4']);
    expect(res.meta).toEqual({ total: 5, page: 2, limit: 2, pages: 3 });
  });

  it('orders radius results deterministically without overlap or false positives', async () => {
    // Same bounding box has 3 rows: w2 (closest), w1 (same distance/near), w_out (outside radius)
    const rows = [
      {
        walletAddress: 'w3',
        lat: 6.08,
        lng: 3.0,
        city: null,
        country: null,
        profile: { name: 'Mid', role: 'FARMER', avatar_url: null, bio: null },
      },
      {
        walletAddress: 'w1',
        lat: 6.01,
        lng: 3.0,
        city: null,
        country: null,
        profile: { name: 'Close B', role: 'FARMER', avatar_url: null, bio: null },
      },
      {
        walletAddress: 'w0',
        lat: 6.01,
        lng: 3.0,
        city: null,
        country: null,
        profile: { name: 'Close A', role: 'FARMER', avatar_url: null, bio: null },
      },
      {
        walletAddress: 'w_corner',
        lat: 6.09,
        lng: 3.09,
        city: null,
        country: null,
        profile: { name: 'Corner', role: 'FARMER', avatar_url: null, bio: null },
      },
    ];
    vi.mocked(prisma.location.findMany).mockResolvedValue(rows as never);

    const page1 = await getFarmerLocations({
      lat: '6',
      lng: '3',
      radius: '11',
      page: '1',
      limit: '2',
    });
    const page2 = await getFarmerLocations({
      lat: '6',
      lng: '3',
      radius: '11',
      page: '2',
      limit: '2',
    });

    expect(page1.meta).toEqual({ total: 3, page: 1, limit: 2, pages: 2 });
    expect(page2.meta).toEqual({ total: 3, page: 2, limit: 2, pages: 2 });
    expect(page1.farmers.map((f) => f.wallet_address)).toEqual(['w0', 'w1']);
    expect(page2.farmers.map((f) => f.wallet_address)).toEqual(['w3']);
    expect(page1.farmers.concat(page2.farmers).map((f) => f.wallet_address)).not.toContain(
      'w_corner'
    );
  });
});

describe('radius search with no hits (#1606)', () => {
  it('returns an empty page when every candidate is outside the radius', async () => {
    vi.mocked(prisma.location.findMany).mockResolvedValue([
      { walletAddress: 'far', lat: 6.09, lng: 3.09, profile: { role: 'FARMER' } },
    ] as never);
    const res = await getFarmerLocations({ lat: '6', lng: '3', radius: '11' });
    expect(res.farmers).toEqual([]);
    expect(res.meta).toEqual({ total: 0, page: 1, limit: 20, pages: 0 });
  });
});
