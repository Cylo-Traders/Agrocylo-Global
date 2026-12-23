import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/types/product";

vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) => {
    // eslint-disable-next-line @next/next/no-img-element
    return <img alt={String(props.alt ?? "")} src={String(props.src ?? "")} />;
  },
}));

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/hooks/useWallet", () => ({
  useWallet: () => ({ connected: true }),
}));

vi.mock("@/context/CartContext", () => ({
  useCart: () => ({
    cart: { groups: [] },
    setQuantityForProduct: vi.fn(),
  }),
}));

vi.mock("@/hooks/useAnalytics", () => ({
  useAnalytics: () => ({
    trackFilterUsage: vi.fn(),
    trackSearchQuery: vi.fn(),
    trackFeatureAdoption: vi.fn(),
  }),
}));

vi.mock("@/hooks/useFavorites", () => ({
  useFavorites: () => ({
    favoriteIds: [],
    toggleFavorite: vi.fn(),
  }),
}));

const mockUseProducts = vi.fn();
vi.mock("@/hooks/queries/useProducts", () => ({
  useProducts: (params: unknown) => mockUseProducts(params),
}));

import MarketPage from "./page";

function makeProduct(index: number, overrides: Partial<Product> = {}): Product {
  return {
    id: `prod-${index}`,
    farmer_wallet: "GFARMER",
    name: `Farm Product ${index}`,
    category: "Vegetables",
    price_per_unit: "10.00",
    currency: "USDC",
    unit: "kg",
    stock_quantity: 50,
    description: "Fresh produce",
    location: "Nairobi, KE",
    delivery_window: "2 days",
    is_available: true,
    image_url: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

describe("MarketPage pagination (#1657)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads products beyond page 1, deduplicates IDs, and resets when filters change", async () => {
    const page1Items = Array.from({ length: 24 }, (_, i) => makeProduct(i + 1));
    // Include prod-24 again on page 2 to verify deduplication.
    const page2Items = [makeProduct(24), makeProduct(25), makeProduct(26)];
    const fruitsItems = [makeProduct(101, { name: "Sweet Mango", category: "Fruits" })];
    const refetch = vi.fn();

    const page1Res = { data: { page: 1, page_size: 24, total: 26, items: page1Items }, isLoading: false, isFetching: false, error: null, refetch };
    const page2Res = { data: { page: 2, page_size: 24, total: 26, items: page2Items }, isLoading: false, isFetching: false, error: null, refetch };
    const fruitsRes = { data: { page: 1, page_size: 24, total: 1, items: fruitsItems }, isLoading: false, isFetching: false, error: null, refetch };

    mockUseProducts.mockImplementation((params: { page?: number; category?: string }) => {
      if (params.category === "Fruits") return fruitsRes;
      if (params.page === 2) return page2Res;
      return page1Res;
    });

    render(<MarketPage />);

    await waitFor(() => expect(screen.getByText("Farm Product 1")).toBeInTheDocument());
    expect(screen.queryByText("Farm Product 25")).not.toBeInTheDocument();

    const loadMoreBtn = screen.getByRole("button", { name: /Load more products/i });
    fireEvent.click(loadMoreBtn);

    await waitFor(() => expect(screen.getByText("Farm Product 25")).toBeInTheDocument());
    expect(screen.getByText("Farm Product 26")).toBeInTheDocument();
    // Deduplication check: prod-24 appears only once.
    expect(screen.getAllByText("Farm Product 24")).toHaveLength(1);
    expect(screen.getByText("26 products found")).toBeInTheDocument();

    // Changing category resets accumulated results back to page 1.
    fireEvent.click(screen.getByText("Fruits"));
    await waitFor(() => expect(screen.getByText("Sweet Mango")).toBeInTheDocument());
    expect(screen.queryByText("Farm Product 1")).not.toBeInTheDocument();
    expect(screen.queryByText("Farm Product 25")).not.toBeInTheDocument();
  });

  it("shows an inline retryable error when loading page 2 fails while keeping page 1 visible", async () => {
    const page1Items = Array.from({ length: 24 }, (_, i) => makeProduct(i + 1));
    const refetchSpy = vi.fn();
    const page1Res = { data: { page: 1, page_size: 24, total: 30, items: page1Items }, isLoading: false, isFetching: false, error: null, refetch: refetchSpy };
    const page2Err = { data: undefined, isLoading: false, isFetching: false, error: new Error("Gateway timeout"), refetch: refetchSpy };

    mockUseProducts.mockImplementation((params: { page?: number }) => {
      if (params.page === 2) return page2Err;
      return page1Res;
    });

    render(<MarketPage />);

    await waitFor(() => expect(screen.getByText("Farm Product 1")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Load more products/i }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByText(/Gateway timeout/i)).toBeInTheDocument();
    expect(screen.getByText("Farm Product 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(refetchSpy).toHaveBeenCalledTimes(1);
  });
});
