import { describe, it, expect } from "vitest";
import {
  extrapolateForecast,
  buildPriceIndexSeries,
  buildYieldEstimates,
  buildForecastDashboard,
} from "./forecastService";

describe("forecastService", () => {
  describe("extrapolateForecast", () => {
    it("returns flat series for single price", () => {
      expect(extrapolateForecast([10], 2)).toEqual([10, 10]);
    });

    it("projects upward trend", () => {
      const out = extrapolateForecast([1, 2, 3, 4], 2);
      expect(out[0]).toBeGreaterThan(4);
      expect(out[1]).toBeGreaterThan(out[0]!);
    });
  });

  describe("buildPriceIndexSeries", () => {
    it("returns empty for no observed prices", () => {
      expect(buildPriceIndexSeries([])).toEqual([]);
    });

    it("uses only observed dated points and appends labeled forecast", () => {
      const series = buildPriceIndexSeries([
        { period: "2026-01", price: 10, observedAt: "2026-01-01", source: "regional-index" },
        { period: "2026-02", price: 12, observedAt: "2026-02-01", source: "regional-index" },
        { period: "2026-03", price: 11, observedAt: "2026-03-01", source: "regional-index" },
      ]);
      expect(series.slice(0, 3).every((p) => typeof p.price === "number")).toBe(true);
      expect(series.slice(0, 3).map((p) => p.period)).toEqual(["2026-01", "2026-02", "2026-03"]);
      expect(series.slice(3).every((p) => p.period.startsWith("Forecast"))).toBe(true);
      expect(series.slice(3).every((p) => p.price == null)).toBe(true);
    });

    it("does not fabricate history from sparse observations", () => {
      expect(buildPriceIndexSeries([{ period: "2026-01", price: 10, observedAt: "2026-01-01" }])).toEqual([]);
    });

    it("keeps bridge on last observed point and sets Forecast 1 to first projected value (#1656)", () => {
      const series = buildPriceIndexSeries([
        { period: "2026-01", price: 10, observedAt: "2026-01-01" },
        { period: "2026-02", price: 12, observedAt: "2026-02-01" },
        { period: "2026-03", price: 14, observedAt: "2026-03-01" },
      ]);
      const lastObserved = series[2]!;
      const firstForecast = series.find((p) => p.price == null && p.forecast != null)!;
      expect(lastObserved.price).toBe(14);
      expect(lastObserved.forecast).toBe(14);
      expect(firstForecast.period).toBe("Forecast 1");
      expect(firstForecast.forecast).toBe(16);
      expect(firstForecast.forecast).not.toBe(lastObserved.price);
    });
  });

  describe("buildYieldEstimates", () => {
    it("returns empty when no observed yield records exist", () => {
      expect(buildYieldEstimates("Maize", [])).toEqual([]);
    });

    it("keeps actuals null when not observed", () => {
      const rows = buildYieldEstimates("Maize", [
        { season: "Q1", estimated: 100, observedAt: "2026-03-31", source: "survey" },
        { season: "Q2", estimated: 120 },
      ]);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.actual).toBeNull();
      expect(rows[1]?.actual).toBeNull();
    });
  });

  describe("buildForecastDashboard", () => {
    it("marks missing observations as sparse with empty charts", () => {
      const data = buildForecastDashboard({ region: "Remote", crop: "Tea" });
      expect(data.sparse).toBe(true);
      expect(data.priceIndex).toEqual([]);
      expect(data.yieldEstimates).toEqual([]);
    });

    it("builds payload only from observed inputs", () => {
      const data = buildForecastDashboard({
        region: "Rift Valley",
        crop: "Maize",
        priceObservations: [
          { period: "2026-01", price: 8, observedAt: "2026-01-01" },
          { period: "2026-02", price: 9, observedAt: "2026-02-01" },
          { period: "2026-03", price: 10, observedAt: "2026-03-01" },
        ],
        yieldObservations: [{ season: "Q1", estimated: 50, actual: 48, observedAt: "2026-03-31" }],
      });
      expect(data.sparse).toBe(false);
      expect(data.priceIndex.length).toBeGreaterThan(0);
      expect(data.latestObservedPrice).toBe(10);
      expect(data.observedPriceCount).toBe(3);
      expect(data.yieldEstimates).toEqual([{ season: "Maize Q1", estimated: 50, actual: 48 }]);
    });

    it("preserves latestObservedPrice for a single observation without fabricating a trend (#1659)", () => {
      const data = buildForecastDashboard({
        region: "Rift Valley",
        crop: "Maize",
        priceObservations: [{ period: "2026-01", price: 18.5, observedAt: "2026-01-01" }],
      });
      expect(data.latestObservedPrice).toBe(18.5);
      expect(data.observedPriceCount).toBe(1);
      expect(data.priceIndex).toEqual([]);
      expect(data.sparse).toBe(false);
    });
  });
});
