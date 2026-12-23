import { Prisma } from '@prisma/client';
import type { Product } from '@prisma/client';
import { prisma } from '../config/database.js';
import { ApiError } from '../http/errors.js';
import { toClientProfile } from '../lib/profileDto.js';
import { listReviewsForSubject } from './reviewService.js';
import { wsManager } from './wsManager.js';

export interface ProductWriteInput {
  name?: string;
  description?: string | null;
  category?: string | null;
  price_per_unit?: string;
  currency?: 'USDC' | 'XLM' | 'EURC' | 'STRK' | string;
  unit?: string;
  stock_quantity?: string | null;
  location?: string;
  chain_network?: string | null;
  delivery_window?: string | null;
  is_available?: boolean;
}

export type ProductDto = {
  id: string;
  [key: string]: unknown;
};

export type ProductGraphData = {
  id: string;
  farmer_wallet: string;
  name: string;
  description: string | null;
  category: string | null;
  price_per_unit: string;
  currency: string;
  unit: string;
  stock_quantity: string | null;
  location: string | null;
  image_url: string | null;
  is_available: boolean;
  created_at: Date;
  updated_at: Date;
  farmer: ReturnType<typeof toClientProfile>;
  price_history: Array<{
    id: string;
    price: string;
    currency: string;
    timestamp: Date;
  }>;
  reviews: Awaited<ReturnType<typeof listReviewsForSubject>>;
};

function parsePage(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? fallback : parsed;
}

function toProductDto(product: Product): ProductDto {
  return {
    id: product.id,
    farmer_wallet: product.farmerWallet,
    name: product.name,
    description: product.description,
    category: product.category,
    price_per_unit: product.pricePerUnit.toString(),
    currency: product.currency,
    unit: product.unit,
    stock_quantity: product.stockQuantity?.toString() ?? null,
    location: product.location,
    image_url: product.imageUrl,
    chain_network: product.chainNetwork,
    delivery_window: product.deliveryWindow,
    is_available: product.isAvailable,
    created_at: product.createdAt,
    updated_at: product.updatedAt,
  };
}

function decimalFilter(value: string | undefined): Prisma.Decimal | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseFloat(value);
  if (Number.isNaN(parsed)) return undefined;
  return new Prisma.Decimal(value);
}

type SortOption = 'price_asc' | 'price_desc' | 'newest' | 'distance';

export async function listProducts(params: {
  farmer?: string;
  category?: string;
  categories?: string;
  search?: string;
  q?: string;
  location?: string;
  minPrice?: string;
  maxPrice?: string;
  price_min?: string;
  price_max?: string;
  page?: string;
  pageSize?: string;
  page_size?: string;
  includeUnavailable?: boolean;
  include_unavailable?: boolean;
  sort?: string;
  lat?: string;
  lng?: string;
}): Promise<{
  page: number;
  page_size: number;
  total: number;
  totalPages: number;
  items: ProductDto[];
}> {
  const page = parsePage(params.page, 1);
  const pageSize = Math.min(parsePage(params.pageSize || params.page_size, 20), 100);
  const where: Prisma.ProductWhereInput =
    params.includeUnavailable || params.include_unavailable ? {} : { isAvailable: true };

  if (params.farmer) {
    where.farmerWallet = params.farmer.toLowerCase();
  }

  // Support both singular 'category' and plural 'categories'
  if (params.category) {
    where.category = params.category;
  } else if (params.categories) {
    const categoryList = params.categories
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    if (categoryList.length > 0) {
      where.category = { in: categoryList };
    }
  }

  // Support both 'search' and 'q'
  const searchTerm = params.search || params.q;
  if (searchTerm) {
    where.OR = [
      { name: { contains: searchTerm, mode: 'insensitive' } },
      { description: { contains: searchTerm, mode: 'insensitive' } },
      { category: { contains: searchTerm, mode: 'insensitive' } },
    ];
  }

  if (params.location) {
    where.location = { contains: params.location, mode: 'insensitive' };
  }

  // Support both naming conventions
  const minPrice = decimalFilter(params.minPrice || params.price_min);
  const maxPrice = decimalFilter(params.maxPrice || params.price_max);
  if (minPrice || maxPrice) {
    where.pricePerUnit = {
      ...(minPrice ? { gte: minPrice } : {}),
      ...(maxPrice ? { lte: maxPrice } : {}),
    };
  }

  // Handle sorting
  const sort = params.sort || 'newest';
  const isValidSort = (s: string): s is SortOption => {
    return ['price_asc', 'price_desc', 'newest', 'distance'].includes(s);
  };

  if (!isValidSort(sort)) {
    throw new ApiError(
      400,
      'Invalid sort value',
      `Invalid sort value: must be one of price_asc, price_desc, newest, distance. Got: ${sort}`
    );
  }

  // Distance sorting requires lat/lng
  if (sort === 'distance' && (!params.lat || !params.lng)) {
    throw new ApiError(400, 'Invalid parameters', 'Distance sort requires lat and lng');
  }

  const orderBy: Prisma.ProductOrderByWithRelationInput =
    sort === 'price_asc'
      ? { pricePerUnit: 'asc' }
      : sort === 'price_desc'
        ? { pricePerUnit: 'desc' }
        : sort === 'distance'
          ? { createdAt: 'asc' } // Fallback: will compute actual distance in app
          : { createdAt: 'desc' }; // newest

  const [total, products] = await prisma.$transaction([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where,
      orderBy,
      take: pageSize,
      skip: (page - 1) * pageSize,
    }),
  ]);

  return {
    page,
    page_size: pageSize,
    total,
    totalPages: Math.ceil(total / pageSize),
    items: products.map(toProductDto),
  };
}

async function emitProductEvent(event: string, product: unknown) {
  wsManager.broadcast(event, product);
}

export async function getProductById(productId: string): Promise<ProductDto> {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw new ApiError(404, 'Not Found', 'Product not found');
  return toProductDto(product);
}

export async function getProductGraphData(productId: string): Promise<ProductGraphData> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: {
      farmer: true,
      priceHistory: {
        orderBy: { timestamp: 'desc' },
      },
    },
  });

  if (!product) throw new ApiError(404, 'Not Found', 'Product not found');

  const reviews = await listReviewsForSubject(product.farmerWallet);

  return {
    ...toProductDto(product),
    farmer: toClientProfile(product.farmer),
    price_history: product.priceHistory.map((entry) => ({
      id: entry.id,
      price: entry.price,
      currency: entry.currency,
      timestamp: entry.timestamp,
    })),
    reviews,
  } as ProductGraphData;
}

const ALLOWED_CURRENCIES = new Set(['USDC', 'XLM', 'EURC', 'STRK']);
const ALLOWED_UNITS = new Set(['kg', 'lb', 'ton', 'bag', 'crate', 'piece', 'liter', 'litre', 'dozen', 'bunch', 'basket', 'g', 'other']);
const ALLOWED_CATEGORIES = new Set([
  'Vegetables',
  'Fruits',
  'Grains',
  'Tubers',
  'Legumes',
  'Livestock',
  'Dairy',
  'Poultry',
  'Spices',
  'Herbs',
  'Nuts',
  'Seeds',
  'Oilseeds',
  'Fibers',
  'Other',
]);

const PRICE_MAX = new Prisma.Decimal('999999999999.999999'); // Decimal(18,6)
const STOCK_MAX = new Prisma.Decimal('99999999.99'); // Decimal(10,2)

function parseDecimalField(
  value: unknown,
  field: string,
  opts: { min: Prisma.Decimal; max: Prisma.Decimal; maxScale: number; allowZero?: boolean }
): Prisma.Decimal {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new ApiError(400, 'Bad Request', `${field} must be a numeric string`);
  }
  const raw = String(value).trim();
  if (!raw || !/^-?\d+(\.\d+)?$/.test(raw)) {
    throw new ApiError(400, 'Bad Request', `${field} must be a valid decimal number`);
  }
  const decimal = new Prisma.Decimal(raw);
  if (!decimal.isFinite()) {
    throw new ApiError(400, 'Bad Request', `${field} must be a finite number`);
  }
  const isZero = decimal.equals(0);
  if (decimal.lessThan(0) || (isZero && !opts.allowZero) || (!isZero && decimal.lessThan(opts.min))) {
    throw new ApiError(
      400,
      'Bad Request',
      `${field} must be ${opts.allowZero ? 'greater than or equal to 0' : 'greater than 0'}`
    );
  }
  if (decimal.greaterThan(opts.max)) {
    throw new ApiError(400, 'Bad Request', `${field} is out of allowed range`);
  }
  const scale = (raw.split('.')[1] ?? '').length;
  if (scale > opts.maxScale) {
    throw new ApiError(400, 'Bad Request', `${field} must have at most ${opts.maxScale} decimal places`);
  }
  return decimal;
}

function normalizeOptionalString(value: unknown, field: string, maxLen: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new ApiError(400, 'Bad Request', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new ApiError(400, 'Bad Request', `${field} must be at most ${maxLen} characters`);
  }
  return trimmed;
}

function normalizeRequiredString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError(400, 'Bad Request', `${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new ApiError(400, 'Bad Request', `${field} must be at most ${maxLen} characters`);
  }
  return trimmed;
}

function normalizeEnum(value: unknown, field: string, allowed: Set<string>, opts?: { upper?: boolean }): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError(400, 'Bad Request', `${field} is required`);
  }
  const normalized = opts?.upper ? value.trim().toUpperCase() : value.trim();
  // Case-insensitive match for categories/units; preserve canonical casing where possible.
  const match = Array.from(allowed).find((a) => a.toLowerCase() === normalized.toLowerCase());
  if (!match) {
    throw new ApiError(400, 'Bad Request', `Invalid ${field}: ${value}`);
  }
  return opts?.upper ? normalized : match;
}

function normalizeCreateInput(input: ProductWriteInput) {
  const name = normalizeRequiredString(input.name, 'name', 200);
  const currency = normalizeEnum(input.currency, 'currency', ALLOWED_CURRENCIES, { upper: true });
  const unit = normalizeEnum(input.unit, 'unit', ALLOWED_UNITS);
  const pricePerUnit = parseDecimalField(input.price_per_unit, 'price_per_unit', {
    min: new Prisma.Decimal('0.000001'),
    max: PRICE_MAX,
    maxScale: 6,
  });
  const stockQuantity =
    input.stock_quantity === undefined || input.stock_quantity === null || input.stock_quantity === ''
      ? null
      : parseDecimalField(input.stock_quantity, 'stock_quantity', {
          min: new Prisma.Decimal('0'),
          max: STOCK_MAX,
          maxScale: 2,
          allowZero: true,
        });

  const description = normalizeOptionalString(input.description, 'description', 2000);
  const location = normalizeOptionalString(input.location, 'location', 200);
  const deliveryWindow = normalizeOptionalString(input.delivery_window, 'delivery_window', 100);
  const chainNetwork = normalizeOptionalString(input.chain_network, 'chain_network', 100);

  let category: string | null | undefined = undefined;
  if (input.category !== undefined) {
    if (input.category === null || (typeof input.category === 'string' && !input.category.trim())) {
      category = null;
    } else {
      category = normalizeEnum(input.category, 'category', ALLOWED_CATEGORIES);
    }
  }

  if (input.is_available !== undefined && typeof input.is_available !== 'boolean') {
    throw new ApiError(400, 'Bad Request', 'is_available must be a boolean');
  }

  return {
    name,
    description: description ?? null,
    category: category ?? null,
    pricePerUnit,
    currency,
    unit,
    stockQuantity,
    location: (location as string | null | undefined) ?? null,
    chainNetwork: (chainNetwork as string | null | undefined) ?? 'stellar:pubnet',
    deliveryWindow: (deliveryWindow as string | null | undefined) ?? null,
    isAvailable: input.is_available ?? true,
  };
}

function normalizeUpdateInput(input: ProductWriteInput): Prisma.ProductUpdateInput {
  const data: Prisma.ProductUpdateInput = {};

  if (input.name !== undefined) data.name = normalizeRequiredString(input.name, 'name', 200);
  if (input.description !== undefined) {
    const v = normalizeOptionalString(input.description, 'description', 2000);
    data.description = v === undefined ? undefined : v;
  }
  if (input.category !== undefined) {
    if (input.category === null || (typeof input.category === 'string' && !input.category.trim())) {
      data.category = null;
    } else {
      data.category = normalizeEnum(input.category, 'category', ALLOWED_CATEGORIES);
    }
  }
  if (input.price_per_unit !== undefined) {
    data.pricePerUnit = parseDecimalField(input.price_per_unit, 'price_per_unit', {
      min: new Prisma.Decimal('0.000001'),
      max: PRICE_MAX,
      maxScale: 6,
    });
  }
  if (input.currency !== undefined) {
    data.currency = normalizeEnum(input.currency, 'currency', ALLOWED_CURRENCIES, { upper: true });
  }
  if (input.unit !== undefined) {
    data.unit = normalizeEnum(input.unit, 'unit', ALLOWED_UNITS);
  }
  if (input.stock_quantity !== undefined) {
    data.stockQuantity =
      input.stock_quantity === null || input.stock_quantity === ''
        ? null
        : parseDecimalField(input.stock_quantity, 'stock_quantity', {
            min: new Prisma.Decimal('0'),
            max: STOCK_MAX,
            maxScale: 2,
            allowZero: true,
          });
  }
  if (input.location !== undefined) {
    const v = normalizeOptionalString(input.location, 'location', 200);
    data.location = v === undefined ? undefined : v;
  }
  if (input.chain_network !== undefined) {
    const v = normalizeOptionalString(input.chain_network, 'chain_network', 100);
    data.chainNetwork = v === undefined ? undefined : v;
  }
  if (input.delivery_window !== undefined) {
    const v = normalizeOptionalString(input.delivery_window, 'delivery_window', 100);
    data.deliveryWindow = v === undefined ? undefined : v;
  }
  if (input.is_available !== undefined) {
    if (typeof input.is_available !== 'boolean') {
      throw new ApiError(400, 'Bad Request', 'is_available must be a boolean');
    }
    data.isAvailable = input.is_available;
  }

  return data;
}

export async function createProduct(
  farmerWallet: string,
  input: ProductWriteInput
): Promise<ProductDto> {
  const normalized = normalizeCreateInput(input);

  // Issue #1128: Enforce farmer/seller role. Profile roles are persisted
  // upper-cased ("FARMER"), so compare case-insensitively.
  const profile = await prisma.profile.findUnique({
    where: { walletAddress: farmerWallet.toLowerCase() },
  });
  const profileRole = profile?.role.trim().toUpperCase();
  if (profile && profileRole !== 'FARMER' && profileRole !== 'SELLER') {
    throw new ApiError(
      403,
      'Forbidden',
      'Only users with farmer or seller role can create products'
    );
  }

  const product = await prisma.product.create({
    data: {
      farmerWallet: farmerWallet.toLowerCase(),
      name: normalized.name,
      description: normalized.description,
      category: normalized.category,
      pricePerUnit: normalized.pricePerUnit,
      currency: normalized.currency,
      unit: normalized.unit,
      stockQuantity: normalized.stockQuantity,
      location: normalized.location,
      chainNetwork: normalized.chainNetwork,
      deliveryWindow: normalized.deliveryWindow,
      isAvailable: normalized.isAvailable,
    },
  });
  const result = toProductDto(product);
  emitProductEvent('product:created', result);
  return result;
}

export async function updateProduct(
  productId: string,
  farmerWallet: string,
  input: ProductWriteInput
): Promise<ProductDto> {
  const existing = await prisma.product.findUnique({ where: { id: productId } });
  if (!existing) throw new ApiError(404, 'Not Found', 'Product not found');
  if (existing.farmerWallet.toLowerCase() !== farmerWallet.toLowerCase()) {
    throw new ApiError(403, 'Forbidden', 'You do not own this product');
  }

  // Issue #1128: Enforce farmer/seller role. Profile roles are persisted
  // upper-cased ("FARMER"), so compare case-insensitively.
  const profile = await prisma.profile.findUnique({
    where: { walletAddress: farmerWallet.toLowerCase() },
  });
  const profileRole = profile?.role.trim().toUpperCase();
  if (profile && profileRole !== 'FARMER' && profileRole !== 'SELLER') {
    throw new ApiError(
      403,
      'Forbidden',
      'Only users with farmer or seller role can update products'
    );
  }

  const data = normalizeUpdateInput(input);
  if (Object.keys(data).length === 0)
    throw new ApiError(400, 'Bad Request', 'No fields provided to update');
  const product = await prisma.product.update({ where: { id: productId }, data });
  const result = toProductDto(product);
  emitProductEvent('product:updated', result);
  return result;
}

export async function softDeleteProduct(productId: string, farmerWallet: string) {
  const result = await updateProduct(productId, farmerWallet, { is_available: false });
  emitProductEvent('product:deleted', result);
  return result;
}

// ── Farmer-owned sales-history price suggestion (Issue #655) ────────────────
// Lightweight, per-farmer, own-history-only suggestion at the point of
// listing — distinct from the market-wide price index (#594) or forecasting
// dashboard (#603), which pool data across farmers.

/** Below this many past sales, a suggestion would be too noisy to show. */
export const MIN_SALES_FOR_SUGGESTION = 3;
/** Caps how far back a suggestion looks, so old prices don't dominate. */
const MAX_SALES_CONSIDERED = 20;

export interface SuggestedPriceResult {
  has_suggestion: boolean;
  suggested_price: string | null;
  currency: string | null;
  unit: string | null;
  sample_count: number;
}

/**
 * Median of `prices`, robust to a single outlier sale skewing a plain
 * average. Returns null below `MIN_SALES_FOR_SUGGESTION` samples.
 */
export function computeSuggestedPrice(prices: number[]): number | null {
  if (prices.length < MIN_SALES_FOR_SUGGESTION) return null;
  const sorted = [...prices].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * Suggests a listing price for `productId` based on the calling farmer's own
 * past `PriceHistory` rows for the same category (falling back to the same
 * product when it has no category), most recent first. Scoped strictly to
 * `farmerWallet` — never reads another farmer's sales history — and to the
 * target product's currency and unit so mixed-currency or mixed-unit history
 * can never be combined as if directly comparable (Issue #970).
 */
export async function getSuggestedPrice(
  productId: string,
  farmerWallet: string
): Promise<SuggestedPriceResult> {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw new ApiError(404, 'Not Found', 'Product not found');
  if (product.farmerWallet.toLowerCase() !== farmerWallet.toLowerCase()) {
    throw new ApiError(403, 'Forbidden', 'You do not own this product');
  }

  const history = await prisma.priceHistory.findMany({
    where: {
      product: product.category
        ? {
            farmerWallet: farmerWallet.toLowerCase(),
            category: product.category,
            currency: product.currency,
            unit: product.unit,
          }
        : {
            id: product.id,
            farmerWallet: farmerWallet.toLowerCase(),
            currency: product.currency,
            unit: product.unit,
          },
    },
    orderBy: { timestamp: 'desc' },
    take: MAX_SALES_CONSIDERED,
    select: { price: true },
  });

  const prices = history.map((row) => Number(row.price)).filter((n) => Number.isFinite(n));
  const suggested = computeSuggestedPrice(prices);

  return {
    has_suggestion: suggested !== null,
    suggested_price: suggested !== null ? suggested.toString() : null,
    currency: suggested !== null ? product.currency : null,
    unit: suggested !== null ? product.unit : null,
    sample_count: prices.length,
  };
}
