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
  crop?: string | null;
  region?: string | null;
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

  for (let i = 0; i < forecastVals.length; i++) {
    const last = series[series.length - 1];
    series.push({
      period: `Forecast ${i + 1}`,
      price: null as unknown as number,
      movingAvg: null,
      forecast: i === 0 ? (last?.price ?? forecastVals[i]!) : forecastVals[i]!,
    });
    if (i === 0 && last) last.forecast = last.price;
  }
  return series.map((p) => ({
    ...p,
    price: typeof p.price === 'number' && !Number.isNaN(p.price) ? p.price : (null as unknown as number),
  }));
}

/** Yield estimates from provenanced records only, scoped to the selected crop and region. */
export function buildYieldEstimates(
  crop: string,
  observations: ObservedYieldPoint[],
  region?: string | null,
): YieldEstimatePoint[] {
  if (!observations.length) return [];
  const normalizedCrop = crop.trim().toLowerCase();
  const filterByCrop = normalizedCrop !== "" && normalizedCrop !== "crop";
  const normalizedRegion = region?.trim().toLowerCase() ?? "";
  const filterByRegion =
    normalizedRegion !== "" && normalizedRegion !== "unknown region";

  return observations
    .filter((o) => {
      if (!Number.isFinite(o.estimated) || o.estimated <= 0) return false;
      if (filterByCrop && o.crop != null && o.crop.trim() !== "") {
        if (o.crop.trim().toLowerCase() !== normalizedCrop) return false;
      }
      if (filterByRegion && o.region !== undefined) {
        const obsRegion = o.region?.trim().toLowerCase() ?? "";
        if (obsRegion !== normalizedRegion) return false;
      }
      return true;
    })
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
  const priceIndex = buildPriceIndexSeries(priceObservations);
  const yieldEstimates = buildYieldEstimates(crop, yieldObservations, input.region);
  const sparse = priceIndex.length === 0 && yieldEstimates.length === 0;

  return { region, crop, priceIndex, yieldEstimates, sparse };
}
