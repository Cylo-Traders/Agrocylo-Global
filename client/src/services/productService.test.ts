import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { listProducts } from "./productService";
import { ApiRequestError } from "@/lib/apiHelper";

describe("productService.listProducts", () => {
  const originalFetch = global.fetch;
  const originalDemo = process.env.NEXT_PUBLIC_DEMO_MODE;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalDemo === undefined) delete process.env.NEXT_PUBLIC_DEMO_MODE;
    else process.env.NEXT_PUBLIC_DEMO_MODE = originalDemo;
  });

  it("returns demo fixtures when demo mode is enabled", async () => {
    process.env.NEXT_PUBLIC_DEMO_MODE = "true";
    global.fetch = vi.fn();
    const result = await listProducts({ page: 1, pageSize: 24 });
    expect(result.items.length).toBeGreaterThan(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("surfaces network errors from apiRequest", async () => {
    process.env.NEXT_PUBLIC_DEMO_MODE = "false";
    global.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(listProducts()).rejects.toMatchObject({ name: "ApiRequestError", code: "NETWORK_ERROR" });
  });

  describe("demo mode filtering/pagination", () => {
    beforeEach(() => {
      process.env.NEXT_PUBLIC_DEMO_MODE = "true";
      global.fetch = vi.fn();
    });

    it("filters by category arrays", async () => {
      const result = await listProducts({ categories: ["Vegetables", "Grains"] });
      expect(result.items.map((p) => p.category).sort()).toEqual(["Grains", "Vegetables"]);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("filters by farmer, location, and in-stock availability", async () => {
      const result = await listProducts({
        farmer: "GDEMOFARMER000000000000000000000000000000000000000000",
        location: "Lagos",
        inStockOnly: true,
      });
      expect(result.items).toHaveLength(1);
      expect(result.items[0].name).toBe("Fresh Tomatoes");
    });

    it("excludes unavailable items by default and can include them", async () => {
      const defaultResult = await listProducts({});
      expect(defaultResult.items.find((p) => p.id === "demo-rice")).toBeUndefined();

      const withUnavailable = await listProducts({ includeUnavailable: true });
      expect(withUnavailable.items.find((p) => p.id === "demo-rice")).toBeDefined();
    });

    it("applies stockMin filter", async () => {
      const result = await listProducts({ stockMin: 100, includeUnavailable: true });
      expect(result.items.map((p) => p.id)).toEqual(["demo-tomatoes"]);
    });

    it("sorts by price descending", async () => {
      const result = await listProducts({ sort: "price-desc", includeUnavailable: true });
      expect(result.items.map((p) => p.name)).toEqual([
        "Parboiled Rice",
        "Fresh Tomatoes",
        "Yam Tubers",
      ]);
    });

    it("paginates results with consistent metadata", async () => {
      const page1 = await listProducts({ page: 1, pageSize: 1, sort: "price-asc", includeUnavailable: true });
      expect(page1.total).toBe(3);
      expect(page1.page).toBe(1);
      expect(page1.page_size).toBe(1);
      expect(page1.items).toHaveLength(1);
      expect(page1.items[0].name).toBe("Yam Tubers");

      const page2 = await listProducts({ page: 2, pageSize: 1, sort: "price-asc", includeUnavailable: true });
      expect(page2.total).toBe(3);
      expect(page2.page).toBe(2);
      expect(page2.items).toHaveLength(1);
      expect(page2.items[0].name).toBe("Fresh Tomatoes");
    });

    it("does not silently apply unsupported rating filters", async () => {
      const result = await listProducts({ ratingMin: 4 });
      expect(result.items).toHaveLength(0);
      expect(result.total).toBe(0);
    });
  });
});
