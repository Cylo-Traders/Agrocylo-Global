import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockBuyerDemandFindMany,
  mockProductFindMany,
  mockLocationFindMany,
  mockProfileFindMany,
} = vi.hoisted(() => ({
  mockBuyerDemandFindMany: vi.fn(),
  mockProductFindMany: vi.fn(),
  mockLocationFindMany: vi.fn(),
  mockProfileFindMany: vi.fn(),
}));

vi.mock('../config/database.js', () => ({
  prisma: {
    buyerDemand: { findMany: mockBuyerDemandFindMany },
    product: { findMany: mockProductFindMany },
    location: { findMany: mockLocationFindMany },
    profile: { findMany: mockProfileFindMany },
  },
}));

import { getBuyerIntentsPage, getDemandData, getTrend } from './marketService.js';

describe('marketService.getDemandData (#1512)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocationFindMany.mockResolvedValue([]);
    mockProfileFindMany.mockResolvedValue([]);
    mockProductFindMany.mockResolvedValue([]);
  });

  it('never sums incompatible units and separates each unit total cleanly', async () => {
    const now = new Date();
    mockBuyerDemandFindMany.mockResolvedValue([
      {
        id: 'd1',
        buyerWallet: 'w1',
        cropName: 'Maize',
        quantityWanted: '100',
        unit: 'kg',
        maxPricePerUnit: '1.5',
        currency: 'XLM',
        region: 'Kano',
        notes: null,
        neededBy: now,
        createdAt: now,
      },
      {
        id: 'd2',
        buyerWallet: 'w2',
        cropName: 'Tomatoes',
        quantityWanted: '40',
        unit: 'crate',
        maxPricePerUnit: '3',
        currency: 'XLM',
        region: 'Lagos',
        notes: null,
        neededBy: now,
        createdAt: now,
      },
    ]);
    mockProductFindMany.mockResolvedValue([
      { name: 'Maize', category: 'Grains' },
      { name: 'Tomatoes', category: 'Vegetables' },
    ]);

    const result = await getDemandData();

    expect(result.volume.has_mixed_units).toBe(true);
    expect(result.volume.total_volume).toBe('100');
    expect(result.volume.unit).toBe('kg');
    expect(result.volume.category_breakdown).toEqual({ Grains: '100' });
    expect(result.volume.totals_by_unit).toEqual([
      { unit: 'kg', total_volume: '100', category_breakdown: { Grains: '100' } },
      { unit: 'crate', total_volume: '40', category_breakdown: { Vegetables: '40' } },
    ]);
  });

  it('tracks missing units as unknown and unknown categories as Uncategorized', async () => {
    const now = new Date();
    mockBuyerDemandFindMany.mockResolvedValue([
      {
        id: 'd1',
        buyerWallet: 'w1',
        cropName: 'Mystery Crop',
        quantityWanted: '25',
        unit: null,
        maxPricePerUnit: null,
        currency: null,
        region: null,
        notes: null,
        neededBy: null,
        createdAt: now,
      },
      {
        id: 'd2',
        buyerWallet: 'w2',
        cropName: 'Maize',
        quantityWanted: '150',
        unit: 'kg',
        maxPricePerUnit: '2',
        currency: 'XLM',
        region: 'Abuja',
        notes: null,
        neededBy: null,
        createdAt: now,
      },
    ]);
    mockProductFindMany.mockResolvedValue([{ name: 'Maize', category: 'Grains' }]);

    const result = await getDemandData();

    expect(result.volume.totals_by_unit).toEqual([
      { unit: 'kg', total_volume: '150', category_breakdown: { Grains: '150' } },
      { unit: 'unknown', total_volume: '25', category_breakdown: { Uncategorized: '25' } },
    ]);
    expect(result.volume.category_breakdown).not.toHaveProperty('Other');
    expect(result.volume.totals_by_unit?.[1]?.category_breakdown).toEqual({ Uncategorized: '25' });
  });

  it('returns client-compatible single-unit shape with reconciled category breakdown', async () => {
    const now = new Date();
    mockBuyerDemandFindMany.mockResolvedValue([
      {
        id: 'd1',
        buyerWallet: 'w1',
        cropName: 'Maize',
        quantityWanted: '60',
        unit: 'kg',
        maxPricePerUnit: '2',
        currency: 'XLM',
        region: 'Abuja',
        notes: null,
        neededBy: null,
        createdAt: now,
      },
      {
        id: 'd2',
        buyerWallet: 'w2',
        cropName: 'Sorghum',
        quantityWanted: '90',
        unit: 'kg',
        maxPricePerUnit: '2',
        currency: 'XLM',
        region: 'Kano',
        notes: null,
        neededBy: null,
        createdAt: now,
      },
    ]);
    mockProductFindMany.mockResolvedValue([{ name: 'Maize', category: 'Grains' }]);

    const result = await getDemandData();

    expect(result.volume).toEqual({
      total_volume: '150',
      unit: 'kg',
      category_breakdown: {
        Grains: '60',
        Uncategorized: '90',
      },
      totals_by_unit: [
        {
          unit: 'kg',
          total_volume: '150',
          category_breakdown: { Grains: '60', Uncategorized: '90' },
        },
      ],
      has_mixed_units: false,
    });
  });

  it('returns empty breakdown for empty demands', async () => {
    mockBuyerDemandFindMany.mockResolvedValue([]);

    const result = await getDemandData();

    expect(result.volume).toEqual({
      total_volume: '0',
      unit: 'kg',
      category_breakdown: {},
      totals_by_unit: [],
      has_mixed_units: false,
    });
  });
});

describe('unit-aware intents, trend and heat map (#1610)', () => {
  const demand = (id: string, cropName: string, quantityWanted: string, unit: string | null) => ({
    id,
    buyerWallet: 'w1',
    cropName,
    quantityWanted,
    unit,
    maxPricePerUnit: null,
    currency: null,
    region: 'Kano',
    notes: null,
    neededBy: null,
    createdAt: new Date(),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockLocationFindMany.mockResolvedValue([{ walletAddress: 'w1', lat: 1, lng: 2, is_public: true }]);
    mockProfileFindMany.mockResolvedValue([]);
    mockProductFindMany.mockResolvedValue([{ name: 'maize', category: 'Grains' }]);
    mockBuyerDemandFindMany.mockResolvedValue([
      demand('d1', 'Maize', '10', ' KG '),
      demand('d2', 'Yam', '500', 'tonne'),
      demand('d3', 'Maize', '7', null),
    ]);
  });

  it('returns the derived category and the real unit on buyer intents', async () => {
    const { items } = await getBuyerIntentsPage();
    expect(items.map((i) => [i.category, i.unit])).toEqual([
      ['Grains', 'kg'],
      [null, 'tonne'],
      ['Grains', 'unknown'],
    ]);
  });

  it('keeps unlisted units separate, with unknown last', async () => {
    const { volume } = await getDemandData();
    expect(volume.totals_by_unit.map((u) => u.unit)).toEqual(['kg', 'tonne', 'unknown']);
  });

  it('weights the heat map by request count when units are mixed', async () => {
    mockBuyerDemandFindMany.mockResolvedValue([
      demand('d1', 'Maize', '1', 'kg'),
      demand('d2', 'Yam', '500', 'tonne'),
      { ...demand('d3', 'Maize', '9', 'kg'), region: 'Lagos' },
      { ...demand('d4', 'Maize', '9', 'kg'), region: 'Lagos' },
    ]);
    const { heatMap } = await getDemandData();
    expect(heatMap.map((h) => [h.label, h.intensity])).toEqual([
      ['Kano', 1],
      ['Lagos', 1],
    ]);
  });

  it('builds the trend from one unit only', async () => {
    const trend = await getTrend(7);
    expect(trend.at(-1)?.volume).toBe(10);
  });
});
