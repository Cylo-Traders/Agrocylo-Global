import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/database.js', () => ({
  prisma: { location: { upsert: vi.fn(), update: vi.fn(), findMany: vi.fn() } },
}));

const { prisma } = await import('../config/database.js');
const { setLocation, updateLocation, getFarmerLocations } = await import('./locationService.js');

const bad = expect.objectContaining({ status: 400 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.location.findMany).mockResolvedValue([]);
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
