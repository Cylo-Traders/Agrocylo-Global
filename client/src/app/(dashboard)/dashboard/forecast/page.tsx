"use client";

import { useMemo } from "react";
import dynamic from "next/dynamic";
import { BarChart3, Leaf, MapPin, TrendingUp } from "lucide-react";

import { StatCard } from "@/components/shared/stat-card";
import { PageHeader } from "@/components/shared/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { useMyProducts } from "@/hooks/queries/useProducts";
import { buildForecastDashboard, type PriceIndexPoint } from "@/services/forecastService";

const PriceForecastChart = dynamic(
  () =>
    import("@/components/shared/charts").then((m) => ({
      default: m.PriceForecastChart,
    })),
  { ssr: false, loading: () => <Skeleton className="h-56 w-full" /> },
);

const YieldEstimateChart = dynamic(
  () =>
    import("@/components/shared/charts").then((m) => ({
      default: m.YieldEstimateChart,
    })),
  { ssr: false, loading: () => <Skeleton className="h-56 w-full" /> },
);

export default function ForecastDashboardPage() {
  const { data: productsResponse, isLoading } = useMyProducts();
  const list = productsResponse?.items ?? [];

  const primary = list[0] as
    | { name?: string; location?: string; stock_quantity?: string | null; price_per_unit?: string; category?: string | null }
    | undefined;

  const listingEstimate = useMemo(() => {
    const prices = list.map((p) => Number((p as { price_per_unit?: string }).price_per_unit) || 0).filter((n) => n > 0);
    if (!prices.length) return null;
    return Math.round((prices.reduce((a, b) => a + b, 0) / prices.length) * 100) / 100;
  }, [list]);

  const dashboard = useMemo(() => {
    const crop = primary?.category || primary?.name || "Crop";
    const region = primary?.location || undefined;
    // No timestamped regional observations are available from the current client APIs.
    return buildForecastDashboard({
      region,
      crop: String(crop),
      priceObservations: [],
      yieldObservations: [],
    });
  }, [primary]);

  const observedPriceSeries = dashboard.priceIndex.filter(
    (p): p is PriceIndexPoint & { price: number } =>
      typeof p.price === "number" && Number.isFinite(p.price) && p.price > 0,
  );
  const latestPrice = observedPriceSeries.length
    ? observedPriceSeries[observedPriceSeries.length - 1]!.price
    : null;
  const nextForecast = dashboard.priceIndex.find(
    (p) => p.price == null && p.forecast != null && Number.isFinite(p.forecast),
  )?.forecast ?? null;
  const observedYields = dashboard.yieldEstimates.filter(
    (y) => Number.isFinite(y.estimated) && y.estimated > 0,
  );
  const avgYield = observedYields.length
    ? observedYields.reduce((sum, y) => sum + y.estimated, 0) / observedYields.length
    : null;
  const hasObservedHistory = observedPriceSeries.length > 0;
  const hasObservedYield = observedYields.length > 0;

  return (
    <div className="space-y-8">
      <PageHeader
        title="Yield & price forecast"
        description="Regional price-index trends and seasonal yield estimates from observed data."
      />

      {isLoading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Skeleton className="h-28 rounded-2xl" />
          <Skeleton className="h-28 rounded-2xl" />
          <Skeleton className="h-28 rounded-2xl" />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <StatCard
            label="Region"
            value={dashboard.region}
            icon={MapPin}
            change={dashboard.crop}
          />
          <StatCard
            label="Observed price index"
            value={latestPrice != null ? latestPrice.toFixed(2) : "—"}
            icon={TrendingUp}
            change={
              nextForecast != null
                ? `Forecast (from observed history): ${Number(nextForecast).toFixed(2)}`
                : "No observed price history"
            }
          />
          <StatCard
            label="Avg observed yield"
            value={avgYield != null ? avgYield.toFixed(1) : "—"}
            icon={Leaf}
            change={hasObservedYield ? "From observed records" : "No observed yield records"}
          />
        </div>
      )}

      {!isLoading && !hasObservedHistory ? (
        <div className="bg-card rounded-2xl border p-10 text-center">
          <BarChart3 className="text-muted-foreground mx-auto mb-3 size-8" />
          <h3 className="text-lg font-semibold">No observed regional price history</h3>
          <p className="text-muted-foreground mt-1 text-sm">
            This chart only shows timestamped regional observations. Listing prices are not shown as historical market data.
          </p>
          {listingEstimate != null && (
            <p className="mt-3 text-sm text-amber-800 bg-amber-50 rounded-lg p-3 inline-block">
              Rough estimate from current listings only (not observed history): {listingEstimate.toFixed(2)} per unit.
            </p>
          )}
        </div>
      ) : (
        <div className="bg-card rounded-2xl border p-6">
          <h2 className="mb-1 font-semibold">Price-index trend</h2>
          <p className="mb-4 text-xs text-muted-foreground">Observed points only; forecast points are labeled projections.</p>
          {isLoading ? <Skeleton className="h-56 w-full" /> : <PriceForecastChart data={dashboard.priceIndex} />}
        </div>
      )}

      {!isLoading && !hasObservedYield ? (
        <div className="bg-card rounded-2xl border p-8 text-center">
          <h3 className="font-semibold">No observed yield records</h3>
          <p className="text-muted-foreground mt-1 text-sm">
            Seasonal actuals are shown only when sourced from observed yield records. No synthetic actuals are displayed.
          </p>
        </div>
      ) : (
        <div className="bg-card rounded-2xl border p-6">
          <h2 className="mb-1 font-semibold">Seasonal yield estimates</h2>
          <p className="mb-4 text-xs text-muted-foreground">Actual values shown only where observed.</p>
          {isLoading ? <Skeleton className="h-56 w-full" /> : <YieldEstimateChart data={dashboard.yieldEstimates} />}
        </div>
      )}
    </div>
  );
}
