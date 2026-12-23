"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { BarChart3, Leaf, MapPin, RefreshCw, TrendingUp } from "lucide-react";

import { Button } from "@/components/ui/button";
import { StatCard } from "@/components/shared/stat-card";
import { PageHeader } from "@/components/shared/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { useMyProducts } from "@/hooks/queries/useProducts";
import { useWallet } from "@/hooks/useWallet";
import {
  buildForecastDashboard,
  fetchForecastObservations,
  type ForecastObservationResponse,
  type PriceIndexPoint,
} from "@/services/forecastService";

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

const EMPTY_OBSERVATIONS: ForecastObservationResponse = {
  priceObservations: [],
  yieldEstimates: [],
};

export default function ForecastDashboardPage() {
  const { authenticated, address } = useWallet();
  const { data: productsResponse, isLoading } = useMyProducts();
  const [observations, setObservations] = useState<ForecastObservationResponse>(EMPTY_OBSERVATIONS);
  const [observationsLoading, setObservationsLoading] = useState(false);
  const [observationsError, setObservationsError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const list = productsResponse?.items ?? [];

  const primary = list[0] as
    | {
        name?: string;
        location?: string;
        stock_quantity?: string | null;
        price_per_unit?: string;
        category?: string | null;
        currency?: string | null;
      }
    | undefined;

  const cropName = primary?.name || undefined;
  const cropCategory = primary?.category || undefined;
  const region = primary?.location || undefined;
  const currency = primary?.currency || undefined;
  const crop = cropName || cropCategory || "Crop";

  const listingEstimate = useMemo(() => {
    const prices = list.map((p) => Number((p as { price_per_unit?: string }).price_per_unit) || 0).filter((n) => n > 0);
    if (!prices.length) return null;
    return Math.round((prices.reduce((a, b) => a + b, 0) / prices.length) * 100) / 100;
  }, [list]);

  useEffect(() => {
    if (!authenticated || !address) {
      setObservations(EMPTY_OBSERVATIONS);
      setObservationsError(null);
      setObservationsLoading(false);
      return;
    }
    if (isLoading) {
      setObservationsLoading(true);
      return;
    }

    let cancelled = false;
    setObservationsLoading(true);
    setObservationsError(null);

    fetchForecastObservations({ crop: cropName || cropCategory, region, currency })
      .then((data) => {
        if (cancelled) return;
        setObservations(data);
      })
      .catch((err) => {
        if (cancelled) return;
        setObservations(EMPTY_OBSERVATIONS);
        setObservationsError(
          err instanceof Error && err.message
            ? err.message
            : "Failed to load forecast observations.",
        );
      })
      .finally(() => {
        if (!cancelled) setObservationsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [authenticated, address, isLoading, cropName, cropCategory, region, currency, reloadKey]);

  const dashboard = useMemo(
    () =>
      buildForecastDashboard({
        region,
        crop: String(crop),
        priceObservations: observations.priceObservations,
        yieldObservations: observations.yieldEstimates,
      }),
    [crop, observations, region],
  );

  const observedPriceSeries = dashboard.priceIndex.filter(
    (p): p is PriceIndexPoint & { price: number } =>
      typeof p.price === "number" && Number.isFinite(p.price) && p.price > 0,
  );
  const latestPrice =
    dashboard.latestObservedPrice ??
    (observedPriceSeries.length
      ? observedPriceSeries[observedPriceSeries.length - 1]!.price
      : null);
  const nextForecast =
    dashboard.priceIndex.find(
      (p) => p.price == null && p.forecast != null && Number.isFinite(p.forecast),
    )?.forecast ?? null;
  const estimatedYields = dashboard.yieldEstimates.filter(
    (y) => Number.isFinite(y.estimated) && y.estimated > 0,
  );
  const avgYield = estimatedYields.length
    ? estimatedYields.reduce((sum, y) => sum + y.estimated, 0) / estimatedYields.length
    : null;
  const hasObservedHistory = dashboard.observedPriceCount > 0;
  const hasTrendSeries = observedPriceSeries.length >= 2;
  const hasYieldEstimates = estimatedYields.length > 0;
  const pageLoading = isLoading || observationsLoading;

  return (
    <div className="space-y-8">
      <PageHeader
        title="Yield & price forecast"
        description="Regional price-index trends and seasonal yield estimates from observed and provenanced data."
      />

      {pageLoading ? (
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
                ? `Forecast (estimated from observed history): ${Number(nextForecast).toFixed(2)}`
                : hasObservedHistory
                  ? "Not enough history to project a trend"
                  : "No observed price history"
            }
          />
          <StatCard
            label="Avg estimated yield"
            value={avgYield != null ? avgYield.toFixed(1) : "—"}
            icon={Leaf}
            change={
              hasYieldEstimates
                ? "Estimated from crop plans"
                : "No yield estimates"
            }
          />
        </div>
      )}

      {observationsError && !pageLoading ? (
        <div
          role="alert"
          className="bg-destructive/10 text-destructive border-destructive/30 flex flex-col gap-3 rounded-2xl border p-6 sm:flex-row sm:items-center sm:justify-between"
        >
          <div>
            <h2 className="font-semibold">Could not load forecast observations</h2>
            <p className="mt-1 text-sm">{observationsError}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-2 self-start sm:self-auto"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            <RefreshCw className="size-4" />
            Retry
          </Button>
        </div>
      ) : (
        <>
          {!pageLoading && !hasObservedHistory ? (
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
          ) : !pageLoading && !hasTrendSeries ? (
            <div className="bg-card rounded-2xl border p-10 text-center">
              <BarChart3 className="text-muted-foreground mx-auto mb-3 size-8" />
              <h3 className="text-lg font-semibold">
                Not enough observed history for a trend or forecast
              </h3>
              <p className="text-muted-foreground mt-1 text-sm">
                1 observed regional price recorded
                {latestPrice != null ? ` (${latestPrice.toFixed(2)})` : ""}. At least 2 timestamped
                observations are needed to calculate a trend or forecast.
              </p>
            </div>
          ) : (
            <div className="bg-card rounded-2xl border p-6">
              <h2 className="mb-1 font-semibold">Price-index trend</h2>
              <p className="mb-4 text-xs text-muted-foreground">
                Observed points only; forecast points are labeled projections.
              </p>
              {pageLoading ? (
                <Skeleton className="h-56 w-full" />
              ) : (
                <PriceForecastChart data={dashboard.priceIndex} />
              )}
            </div>
          )}

          {!pageLoading && !hasYieldEstimates ? (
            <div className="bg-card rounded-2xl border p-8 text-center">
              <h3 className="font-semibold">No yield estimates available</h3>
              <p className="text-muted-foreground mt-1 text-sm">
                Seasonal estimates come from your crop plans or observed yield records. Estimates are never shown as observed actuals.
              </p>
            </div>
          ) : (
            <div className="bg-card rounded-2xl border p-6">
              <h2 className="mb-1 font-semibold">Seasonal yield estimates</h2>
              <p className="mb-4 text-xs text-muted-foreground">
                Estimated values from your crop plans; actual values shown only where observed.
              </p>
              {pageLoading ? (
                <Skeleton className="h-56 w-full" />
              ) : (
                <YieldEstimateChart data={dashboard.yieldEstimates} />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
