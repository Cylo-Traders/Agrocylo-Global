import { calculateMovingAverage } from "@/services/priceService";
import { apiRequest } from "@/lib/apiHelper";

export interface PriceIndexPoint {
  period: string;
  price: number;
  forecast?: number | null;
  movingAvg?: number | null;
}

export interface YieldEstimatePoint {
  season: string;
  estimated: number;
  actual?: number | null;
}

export interface ForecastDashboardData {
  region: string;
  crop: string;
  priceIndex: PriceIndexPoint[];
  yieldEstimates: YieldEstimatePoint[];
  /** Most recent valid observed price, including when only a single observation exists (#1659). */
  latestObservedPrice: number | null;
  /** Count of valid positive observed price records (#1659). */
  observedPriceCount: number;
  sparse: boolean;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Simple linear extrapolation of the last n points for a short forecast horizon. */
export function extrapolateForecast(prices: number[], horizon = 3): number[] {
  if (prices.length < 2) {
    const last = prices[prices.length - 1] ?? 0;
    return Array.from({ length: horizon }, () => Math.round(last * 100) / 100);
  }

  const n = Math.min(prices.length, 6);
  const slice = prices.slice(-n);
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < slice.length; i++) {
    sumX += i;
    sumY += slice[i];
    sumXY += i * slice[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX || 1;
  const slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  const start = slice.length;

  return Array.from({ length: horizon }, (_, i) => {
    const y = intercept + slope * (start + i);
    return Math.round(Math.max(0, y) * 100) / 100;
  });
}

export interface ObservedPricePoint {
  period: string;
  price: number;
  observedAt?: string;
  source?: string;
}

export interface ObservedYieldPoint {
  season: string;
  estimated: number;
  actual?: number | null;
  observedAt?: string;
  source?: string;
}

export interface ForecastObservationResponse {
  priceObservations: ObservedPricePoint[];
  yieldEstimates: ObservedYieldPoint[];
}

/**
 * Load timestamped, provenanced forecast inputs for the authenticated farmer.
 * Price observations are recorded sale history; yield inputs are estimates
 * from crop plans and never carry observed actuals.
 */
export async function fetchForecastObservations(params: {
  crop?: string | null;
  region?: string | null;
  currency?: string | null;
} = {}): Promise<ForecastObservationResponse> {
  const query = new URLSearchParams();
  if (params.crop?.trim()) query.set("crop", params.crop.trim());
  if (params.region?.trim()) query.set("region", params.region.trim());
  if (params.currency?.trim()) query.set("currency", params.currency.trim());
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiRequest<ForecastObservationResponse>(`/forecast/observations${suffix}`);
}

/**
 * Build a regional price-index series from timestamped observed prices only.
 */
export function buildPriceIndexSeries(
  observations: ObservedPricePoint[],
): PriceIndexPoint[] {
  if (!observations.length) return [];
  const prices = observations.map((o) => o.price).filter((n) => Number.isFinite(n) && n > 0);
  if (prices.length !== observations.length || prices.length < 2) return [];

  const ma = calculateMovingAverage(prices, 3);
  const forecastVals = extrapolateForecast(prices, 3);
  const series: PriceIndexPoint[] = observations.map((o, i) => ({
    period: o.period,
    price: o.price,
    movingAvg: Number.isFinite(ma[i]!) ? ma[i]! : null,
    forecast: null,
  }));

  // Bridge the chart's forecast line from the last observed point (which keeps
  // its observed `price`) while every future `Forecast N` point (`price: null`)
  // carries a genuine extrapolated projection from `forecastVals` (#1656).
  const lastObserved = series[series.length - 1];
  if (lastObserved) {
    lastObserved.forecast = lastObserved.price;
  }

  for (let i = 0; i < forecastVals.length; i++) {
    series.push({
      period: `Forecast ${i + 1}`,
      price: null as unknown as number,
      movingAvg: null,
      forecast: forecastVals[i]!,
    });
  }
  return series.map((p) => ({
    ...p,
    price: typeof p.price === 'number' && !Number.isNaN(p.price) ? p.price : (null as unknown as number),
  }));
}

/** Yield estimates from provenanced records only. No fabricated actuals. */
export function buildYieldEstimates(
  crop: string,
  observations: ObservedYieldPoint[],
): YieldEstimatePoint[] {
  if (!observations.length) return [];
  return observations
    .filter((o) => Number.isFinite(o.estimated) && o.estimated > 0)
    .map((o) => ({
      season: o.season.includes(crop) ? o.season : `${crop} ${o.season}`,
      estimated: o.estimated,
      actual: typeof o.actual === 'number' && Number.isFinite(o.actual) ? o.actual : null,
    }));
}

/**
 * Compose dashboard payload. Only observed, dated/provenanced inputs produce charts.
 */
export function buildForecastDashboard(input: {
  region?: string | null;
  crop?: string | null;
  priceObservations?: ObservedPricePoint[];
  yieldObservations?: ObservedYieldPoint[];
}): ForecastDashboardData {
  const region = input.region?.trim() || "Unknown region";
  const crop = input.crop?.trim() || "Crop";
  const priceObservations = input.priceObservations ?? [];
  const yieldObservations = input.yieldObservations ?? [];
  const validObservedPrices = priceObservations.filter(
    (o) => Number.isFinite(o.price) && o.price > 0,
  );
  const observedPriceCount = validObservedPrices.length;
  const latestObservedPrice =
    observedPriceCount > 0 ? validObservedPrices[observedPriceCount - 1]!.price : null;
  const priceIndex = buildPriceIndexSeries(priceObservations);
  const yieldEstimates = buildYieldEstimates(crop, yieldObservations);
  const sparse = observedPriceCount === 0 && yieldEstimates.length === 0;

  return {
    region,
    crop,
    priceIndex,
    yieldEstimates,
    latestObservedPrice,
    observedPriceCount,
    sparse,
  };
}
