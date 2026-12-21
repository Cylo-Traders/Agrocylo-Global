import { prisma } from '../config/database.js';

const UNITS = ['kg', 'bag', 'crate', 'piece', 'litre', 'dozen', 'bunch'] as const;
const UNKNOWN_UNIT = 'unknown';
const UNKNOWN_CATEGORY = 'Uncategorized';

export interface DemandUnitSummary {
  unit: string;
  total_volume: string;
  category_breakdown: Record<string, string>;
}

function normalizeDemandUnit(value: string | null | undefined): string {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : UNKNOWN_UNIT;
}

function formatDemandQty(value: number): string {
  return String(Math.round(value * 1_000_000) / 1_000_000);
}

const BATCH_SIZE = 1000;
const DEFAULT_INTENT_LIMIT = 50;
const MAX_INTENT_LIMIT = 200;

type DemandRow = Awaited<ReturnType<typeof prisma.buyerDemand.findMany>>[number];

function qty(row: DemandRow): number {
  const n = Number.parseFloat(row.quantityWanted ?? '');
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Round coordinates to 1 decimal place (~11 km regional precision) for public analytics (#1516). */
function coarsenCoordinate(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Pages through all matching demand rows in `BATCH_SIZE` chunks so aggregate totals,
 * heatmaps, and trends remain complete past 1,000 rows without unbounded single queries (#1517).
 */
async function allDemands(since?: Date): Promise<DemandRow[]> {
  const rows: DemandRow[] = [];
  let skip = 0;
  let previousFirstId: string | undefined;

  while (true) {
    const batch = await prisma.buyerDemand.findMany({
      where: since ? { createdAt: { gte: since } } : {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: BATCH_SIZE,
    });
    if (batch.length === 0) break;
    // Guard against unpaginated static test mocks returning the exact same leading row.
    if (skip > 0 && batch[0]?.id !== undefined && batch[0].id === previousFirstId) break;
    previousFirstId = batch[0]?.id;
    rows.push(...batch);
    if (batch.length < BATCH_SIZE) break;
    skip += batch.length;
  }
  return rows;
}

/**
 * Map of lowercase wallet -> region-coarsened [lat, lng] strictly for opted-in public locations.
 * Locations with `is_public = false` are never queried or exposed (#1516).
 */
async function coordsByWallet(rows: DemandRow[]): Promise<Map<string, [number, number]>> {
  const wallets = [...new Set(rows.map((r) => r.buyerWallet))];
  const map = new Map<string, [number, number]>();
  if (wallets.length === 0) return map;
  const locations = await prisma.location.findMany({
    where: { walletAddress: { in: wallets }, is_public: true },
    select: { walletAddress: true, lat: true, lng: true, is_public: true },
  });
  for (const l of locations) {
    if (l.is_public === false) continue;
    map.set(l.walletAddress.toLowerCase(), [coarsenCoordinate(l.lat), coarsenCoordinate(l.lng)]);
  }
  return map;
}

async function lookupProductCategories(cropNames: string[]): Promise<Map<string, string>> {
  const byCrop = new Map<string, string>();
  if (cropNames.length === 0 || typeof prisma.product?.findMany !== 'function') {
    return byCrop;
  }
  const products = await prisma.product.findMany({
    where: { name: { in: cropNames, mode: 'insensitive' } },
    select: { name: true, category: true },
    // Newest listing wins when products of one name disagree on category.
    orderBy: { createdAt: 'desc' },
  });
  for (const product of products ?? []) {
    const category = product.category?.trim();
    const key = product.name.trim().toLowerCase();
    if (category && !byCrop.has(key)) {
      byCrop.set(key, category);
    }
  }
  return byCrop;
}

function resolveRowCategory(row: DemandRow, productCategories: Map<string, string>): string {
  const inlineCategory = (row as DemandRow & { category?: string | null }).category?.trim();
  if (inlineCategory) return inlineCategory;
  const matched = productCategories.get(row.cropName.trim().toLowerCase());
  return matched || UNKNOWN_CATEGORY;
}

function categoriesFor(rows: DemandRow[]) {
  return lookupProductCategories([...new Set(rows.map((r) => r.cropName.trim()))]);
}

/** Known units in `UNITS` order, then other named units, then unknown. */
function unitRank(unit: string): number {
  if (unit === UNKNOWN_UNIT) return UNITS.length + 1;
  const index = (UNITS as readonly string[]).indexOf(unit);
  return index === -1 ? UNITS.length : index;
}

/** Totals and category breakdowns per unit. Quantities in different units are never added. */
function summarizeByUnit(rows: DemandRow[], categories: Map<string, string>): DemandUnitSummary[] {
  const byUnit = new Map<string, { total: number; byCategory: Map<string, number> }>();
  for (const row of rows) {
    const amount = qty(row);
    if (amount === 0) continue;
    const unit = normalizeDemandUnit(row.unit);
    const bucket = byUnit.get(unit) ?? { total: 0, byCategory: new Map<string, number>() };
    const category = resolveRowCategory(row, categories);
    bucket.total += amount;
    bucket.byCategory.set(category, (bucket.byCategory.get(category) ?? 0) + amount);
    byUnit.set(unit, bucket);
  }
  return [...byUnit.entries()]
    .sort(([a], [b]) => unitRank(a) - unitRank(b) || a.localeCompare(b))
    .map(([unit, bucket]) => ({
      unit,
      total_volume: formatDemandQty(bucket.total),
      category_breakdown: Object.fromEntries(
        [...bucket.byCategory].map(([category, total]) => [category, formatDemandQty(total)])
      ),
    }));
}

async function formatBuyerIntents(rows: DemandRow[], categories: Map<string, string>) {
  const coords = await coordsByWallet(rows);
  const names = await prisma.profile.findMany({
    where: { walletAddress: { in: [...new Set(rows.map((r) => r.buyerWallet))] } },
    select: { walletAddress: true, name: true },
  });
  const nameByWallet = new Map(names.map((p) => [p.walletAddress.toLowerCase(), p.name]));
  return rows.map((r) => ({
    id: r.id,
    buyer_name: nameByWallet.get(r.buyerWallet.toLowerCase()) ?? 'Buyer',
    product_name: r.cropName,
    category: categories.get(r.cropName.trim().toLowerCase()) ?? null,
    quantity: r.quantityWanted ?? '0',
    unit: normalizeDemandUnit(r.unit),
    location: {
      region: r.region ?? 'Unknown',
      coordinates: coords.get(r.buyerWallet.toLowerCase()) ?? ([0, 0] as [number, number]),
    },
    created_at: r.createdAt.toISOString(),
    ...(r.neededBy ? { timeline: `By ${r.neededBy.toISOString().slice(0, 10)}` } : {}),
    ...(r.maxPricePerUnit
      ? { budget_range: `Up to ${r.maxPricePerUnit} ${r.currency ?? ''}`.trim() }
      : {}),
  }));
}

function buildHeatMap(rows: DemandRow[], coords: Map<string, [number, number]>) {
  const groups = new Map<string, { weight: number; points: [number, number][] }>();
  // Quantities are comparable only within one unit; with mixed units, count requests instead.
  const sameUnit = new Set(rows.map((r) => normalizeDemandUnit(r.unit))).size <= 1;
  for (const r of rows) {
    if (!r.region) continue;
    const g = groups.get(r.region) ?? { weight: 0, points: [] };
    g.weight += sameUnit ? qty(r) || 1 : 1;
    const c = coords.get(r.buyerWallet.toLowerCase());
    if (c) g.points.push(c);
    groups.set(r.region, g);
  }
  const located = [...groups.entries()].filter(([, g]) => g.points.length > 0);
  const max = Math.max(1, ...located.map(([, g]) => g.weight));
  return located.map(([label, g]) => ({
    coordinates: [
      coarsenCoordinate(g.points.reduce((s, p) => s + p[0], 0) / g.points.length),
      coarsenCoordinate(g.points.reduce((s, p) => s + p[1], 0) / g.points.length),
    ] as [number, number],
    intensity: g.weight / max,
    label,
  }));
}

/** Daily volume in a single unit, so the series never mixes units. */
function buildTrend(rows: DemandRow[], days: number, unit: string) {
  const byDay = new Map<string, number>();
  for (let i = days - 1; i >= 0; i--) {
    byDay.set(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10), 0);
  }
  for (const r of rows) {
    const day = r.createdAt.toISOString().slice(0, 10);
    if (byDay.has(day) && normalizeDemandUnit(r.unit) === unit) {
      byDay.set(day, byDay.get(day)! + qty(r));
    }
  }
  return [...byDay.entries()].map(([date, volume]) => ({ date, volume }));
}

export async function getDemandData() {
  const rows = await allDemands();
  const since30d = Date.now() - 30 * 86_400_000;
  const recentRows = rows.filter((r) => r.createdAt.getTime() >= since30d);
  const coords = await coordsByWallet(rows);
  const categories = await categoriesFor(rows);
  const intents = await formatBuyerIntents(rows.slice(0, DEFAULT_INTENT_LIMIT), categories);
  const heatMap = buildHeatMap(rows, coords);

  const totalsByUnit = summarizeByUnit(rows, categories);
  // The headline figures describe one unit (kg when present); the rest are in totals_by_unit.
  const primary = totalsByUnit[0] ?? { unit: 'kg', total_volume: '0', category_breakdown: {} };
  const trend = buildTrend(recentRows, 30, primary.unit);

  return {
    volume: {
      total_volume: primary.total_volume,
      unit: primary.unit,
      category_breakdown: primary.category_breakdown,
      totals_by_unit: totalsByUnit,
      has_mixed_units: totalsByUnit.length > 1,
    },
    intents,
    intents_meta: {
      total: rows.length,
      page: 1,
      limit: DEFAULT_INTENT_LIMIT,
      truncated: rows.length > DEFAULT_INTENT_LIMIT,
    },
    heatMap,
    trend,
  };
}

export async function getBuyerIntentsPage(limit = DEFAULT_INTENT_LIMIT, page = 1) {
  const safeLimit = Math.min(Math.max(limit, 1), MAX_INTENT_LIMIT);
  const safePage = Math.max(page, 1);
  const skip = (safePage - 1) * safeLimit;
  const rows = await prisma.buyerDemand.findMany({
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    skip,
    take: safeLimit,
  });
  const total =
    typeof prisma.buyerDemand.count === 'function'
      ? await prisma.buyerDemand.count()
      : skip + rows.length;
  const items = await formatBuyerIntents(rows, await categoriesFor(rows));
  return {
    items,
    meta: {
      total,
      page: safePage,
      limit: safeLimit,
      truncated: total > skip + items.length,
    },
  };
}

export async function getBuyerIntents(limit = DEFAULT_INTENT_LIMIT, page = 1) {
  const { items } = await getBuyerIntentsPage(limit, page);
  return items;
}

/** Aggregates buyer demand by region; coordinates are region-level averages of public locations. */
export async function getHeatMap() {
  const rows = await allDemands();
  const coords = await coordsByWallet(rows);
  return buildHeatMap(rows, coords);
}

export async function getTrend(days: number) {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await allDemands(since);
  const unit = summarizeByUnit(rows, new Map())[0]?.unit ?? 'kg';
  return buildTrend(rows, days, unit);
}
