import { render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/dynamic", () => ({
  default: () => {
    const Stub = ({ data }: { data: unknown[] }) => (
      <div data-testid="chart-stub">{Array.isArray(data) ? data.length : 0}</div>
    );
    return Stub;
  },
}));

vi.mock("@/hooks/queries/useProducts", () => ({
  useMyProducts: vi.fn(),
}));

vi.mock("@/hooks/useWallet", () => ({
  useWallet: () => ({ authenticated: true, address: "GFARMER" }),
}));

const { fetchForecastObservations } = vi.hoisted(() => ({
  fetchForecastObservations: vi.fn(),
}));

vi.mock("@/services/forecastService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/forecastService")>();
  return { ...actual, fetchForecastObservations };
});

import ForecastDashboardPage from "./page";
import { useMyProducts } from "@/hooks/queries/useProducts";

const mockUseMyProducts = vi.mocked(useMyProducts);
type MyProductsResult = ReturnType<typeof useMyProducts>;

describe("ForecastDashboardPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchForecastObservations.mockResolvedValue({
      priceObservations: [],
      yieldEstimates: [],
    });
  });

  it("shows loading skeletons", () => {
    mockUseMyProducts.mockReturnValue({
      data: undefined,
      isLoading: true,
    } as unknown as MyProductsResult);

    const { container } = render(<ForecastDashboardPage />);
    expect(screen.getByText("Yield & price forecast")).toBeInTheDocument();
    expect(container.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0);
  });

  it("shows truthful empty states when the source has no records", async () => {
    mockUseMyProducts.mockReturnValue({
      data: { items: [] },
      isLoading: false,
    } as unknown as MyProductsResult);

    render(<ForecastDashboardPage />);
    await waitFor(() =>
      expect(screen.getByText(/No observed regional price history/i)).toBeInTheDocument(),
    );
    expect(screen.getByText(/No yield estimates available/i)).toBeInTheDocument();
    expect(screen.queryByText(/Avg observed yield/i)).not.toBeInTheDocument();
  });

  it("renders charts when observations are populated", async () => {
    mockUseMyProducts.mockReturnValue({
      data: {
        items: [
          {
            id: "p1",
            name: "Maize",
            category: "Grains",
            location: "Rift Valley",
            price_per_unit: "12.5",
            stock_quantity: "100",
            currency: "USDC",
          },
        ],
      },
      isLoading: false,
    } as unknown as MyProductsResult);
    fetchForecastObservations.mockResolvedValue({
      priceObservations: [
        { period: "2026-01-01", price: 10, observedAt: "2026-01-01T00:00:00.000Z", source: "price_history:USDC" },
        { period: "2026-02-01", price: 12, observedAt: "2026-02-01T00:00:00.000Z", source: "price_history:USDC" },
      ],
      yieldEstimates: [
        { season: "Maize 2026 Q2", estimated: 500, actual: null, observedAt: "2026-01-01T00:00:00.000Z", source: "crop_plan" },
      ],
    });

    render(<ForecastDashboardPage />);
    await waitFor(() => expect(screen.getByText("Price-index trend")).toBeInTheDocument());
    expect(screen.getByText("Seasonal yield estimates")).toBeInTheDocument();
    expect(screen.getByText("Rift Valley")).toBeInTheDocument();
    expect(screen.getByText(/Avg estimated yield/i)).toBeInTheDocument();
    await waitFor(() => {
      const counts = screen.getAllByTestId("chart-stub").map((el) => Number(el.textContent));
      expect(counts.some((count) => count > 0)).toBe(true);
    });
  });

  it("displays the first projected price rather than repeating the last observed price (#1656)", async () => {
    mockUseMyProducts.mockReturnValue({
      data: { items: [{ id: "p1", name: "Maize", location: "Rift Valley", price_per_unit: "12" }] },
      isLoading: false,
    } as unknown as MyProductsResult);
    fetchForecastObservations.mockResolvedValue({
      priceObservations: [
        { period: "2026-01-01", price: 10, observedAt: "2026-01-01T00:00:00.000Z" },
        { period: "2026-02-01", price: 12, observedAt: "2026-02-01T00:00:00.000Z" },
        { period: "2026-03-01", price: 14, observedAt: "2026-03-01T00:00:00.000Z" },
      ],
      yieldEstimates: [],
    });

    render(<ForecastDashboardPage />);
    await waitFor(() => expect(screen.getByText("14.00")).toBeInTheDocument());
    expect(
      screen.getByText(/Forecast \(estimated from observed history\): 16\.00/i),
    ).toBeInTheDocument();
  });

  it("shows the single observed price in summary metrics with a distinct non-empty chart message (#1659)", async () => {
    mockUseMyProducts.mockReturnValue({
      data: { items: [{ id: "p1", name: "Maize", location: "Rift Valley", price_per_unit: "12" }] },
      isLoading: false,
    } as unknown as MyProductsResult);
    fetchForecastObservations.mockResolvedValue({
      priceObservations: [
        { period: "2026-01-01", price: 18.5, observedAt: "2026-01-01T00:00:00.000Z" },
      ],
      yieldEstimates: [],
    });

    render(<ForecastDashboardPage />);
    await waitFor(() => expect(screen.getByText("18.50")).toBeInTheDocument());
    expect(screen.getByText(/Not enough observed history for a trend or forecast/i)).toBeInTheDocument();
    expect(screen.queryByText(/No observed regional price history/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Forecast \(estimated from observed history\)/i)).not.toBeInTheDocument();
  });
});
