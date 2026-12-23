import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Issue #1597: the public listing payload only carries active rental windows
// (startDate/endDate). Rental status and the Return & Refund action come from
// the authenticated renter/lister view instead.

const wallet = vi.hoisted(() => ({ address: null as string | null, authenticated: false }));
vi.mock("@/hooks/useWallet", () => ({ useWallet: () => wallet }));

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/apiHelper", () => ({ apiRequest }));

import EquipmentPage from "./page";

const RENTER = "GRENTERWALLET";
const LISTER = "GLISTERWALLET";

// Exactly what GET /equipment/listings returns: rentals are bare windows.
const publicListing = {
  id: "el-1",
  ownerWallet: LISTER,
  title: "Tractor",
  description: null,
  listingType: "EQUIPMENT_RENTAL",
  pricePerUnit: "50",
  depositAmount: "100",
  currency: "XLM",
  unit: "day",
  location: null,
  isAvailable: true,
  rentals: [{ startDate: "2027-01-01T00:00:00.000Z", endDate: "2027-01-05T00:00:00.000Z" }],
};

function myRental(overrides: Record<string, unknown> = {}) {
  return {
    id: "er-1",
    listingId: "el-1",
    listingTitle: "Tractor",
    renterWallet: RENTER,
    startDate: "2027-01-01T00:00:00.000Z",
    endDate: "2027-01-05T00:00:00.000Z",
    status: "ACTIVE",
    depositAmount: "100",
    depositStatus: "HELD",
    depositRefunded: false,
    currency: "XLM",
    role: "LISTER",
    canReturn: true,
    ...overrides,
  };
}

function route(handlers: Record<string, unknown>) {
  apiRequest.mockImplementation(async (path: string, options?: { method?: string }) => {
    const key = `${options?.method ?? "GET"} ${path}`;
    if (!(key in handlers)) throw new Error(`unexpected request ${key}`);
    const value = handlers[key];
    return typeof value === "function" ? (value as () => unknown)() : value;
  });
}

describe("EquipmentPage rentals (#1597)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wallet.address = null;
    wallet.authenticated = false;
    vi.spyOn(window, "alert").mockImplementation(() => {});
  });

  it("renders public booking windows without status, renter or return actions", async () => {
    route({ "GET /equipment/listings": [publicListing] });

    render(<EquipmentPage />);

    await waitFor(() => expect(screen.getByText("Tractor")).toBeInTheDocument());
    expect(screen.getByText("Booked:")).toBeInTheDocument();
    expect(screen.queryByText(/Status:/)).toBeNull();
    expect(screen.queryByText(RENTER)).toBeNull();
    expect(screen.queryByRole("button", { name: /return & refund/i })).toBeNull();
    expect(apiRequest).not.toHaveBeenCalledWith("/equipment/rentals");
  });

  it("lets the lister see private rental status and return the equipment", async () => {
    wallet.address = LISTER;
    wallet.authenticated = true;
    let returned = false;
    route({
      "GET /equipment/listings": [publicListing],
      "GET /equipment/rentals": () =>
        returned
          ? [myRental({ status: "RETURNED", depositStatus: "REFUNDED", canReturn: false })]
          : [myRental()],
      "POST /equipment/rentals/er-1/return": () => {
        returned = true;
        return { message: "Equipment returned", rental: {}, settlement: null, idempotent: false, retryable: false };
      },
    });

    render(<EquipmentPage />);

    const row = await screen.findByTestId("my-rental-er-1");
    expect(within(row).getByText(/Status: ACTIVE/)).toBeInTheDocument();
    expect(within(row).getByText(/You listed this/)).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: /return & refund/i }));

    await waitFor(() =>
      expect(apiRequest).toHaveBeenCalledWith("/equipment/rentals/er-1/return", {
        method: "POST",
        body: { confirmCondition: true },
      }),
    );
    await waitFor(() =>
      expect(within(screen.getByTestId("my-rental-er-1")).getByText(/Status: RETURNED/)).toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: /return & refund/i })).toBeNull();
    expect(window.alert).toHaveBeenCalledWith("Equipment returned");
  });

  it("shows the renter their rental status without a return action", async () => {
    wallet.address = RENTER;
    wallet.authenticated = true;
    route({
      "GET /equipment/listings": [publicListing],
      "GET /equipment/rentals": [myRental({ role: "RENTER", canReturn: false })],
    });

    render(<EquipmentPage />);

    const row = await screen.findByTestId("my-rental-er-1");
    expect(within(row).getByText(/You rented this/)).toBeInTheDocument();
    expect(within(row).getByText(/Status: ACTIVE/)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /return & refund/i })).toBeNull();
  });
});

describe("EquipmentPage wallet session isolation (#1658)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wallet.address = null;
    wallet.authenticated = false;
    vi.spyOn(window, "alert").mockImplementation(() => {});
  });

  it("clears private rentals on disconnect and does not leak them when another wallet fails to load", async () => {
    wallet.address = LISTER;
    wallet.authenticated = true;
    let shouldFail = false;

    route({
      "GET /equipment/listings": [publicListing],
      "GET /equipment/rentals": () => {
        if (shouldFail) throw new Error("Rentals unavailable for new wallet");
        return [myRental({ id: "er-wallet-a", listingTitle: "Wallet A Tractor" })];
      },
    });

    const { rerender } = render(<EquipmentPage />);
    expect(await screen.findByTestId("my-rental-er-wallet-a")).toBeInTheDocument();

    // Disconnect wallet
    wallet.address = null;
    wallet.authenticated = false;
    rerender(<EquipmentPage />);

    expect(screen.queryByTestId("my-rental-er-wallet-a")).toBeNull();
    expect(screen.queryByText("Your Rentals")).toBeNull();

    // Connect wallet B whose request fails
    shouldFail = true;
    wallet.address = RENTER;
    wallet.authenticated = true;
    rerender(<EquipmentPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Rentals unavailable for new wallet");
    expect(screen.queryByTestId("my-rental-er-wallet-a")).toBeNull();
  });

  it("clears previous wallet rentals on direct wallet switch and ignores stale responses from earlier wallet", async () => {
    wallet.address = LISTER;
    wallet.authenticated = true;

    let resolveWalletA!: (value: unknown) => void;
    let resolveWalletB!: (value: unknown) => void;
    let callCount = 0;

    route({
      "GET /equipment/listings": [publicListing],
      "GET /equipment/rentals": () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveWalletA = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveWalletB = resolve;
        });
      },
    });

    const { rerender } = render(<EquipmentPage />);
    expect(await screen.findByText("Loading your rentals...")).toBeInTheDocument();

    // Switch directly to wallet B before wallet A's request resolves
    wallet.address = RENTER;
    wallet.authenticated = true;
    rerender(<EquipmentPage />);

    // Wallet A resolves late — must be ignored
    resolveWalletA([myRental({ id: "er-stale-a", listingTitle: "Stale Wallet A Rental" })]);
    await waitFor(() => expect(callCount).toBe(2));
    expect(screen.queryByTestId("my-rental-er-stale-a")).toBeNull();

    // Wallet B resolves
    resolveWalletB([myRental({ id: "er-fresh-b", listingTitle: "Wallet B Sprayer", role: "RENTER", canReturn: false })]);
    expect(await screen.findByTestId("my-rental-er-fresh-b")).toBeInTheDocument();
    expect(screen.queryByTestId("my-rental-er-stale-a")).toBeNull();
  });

  it("clears previous wallet rentals immediately when switching to a wallet whose request fails", async () => {
    wallet.address = LISTER;
    wallet.authenticated = true;

    let currentCall = 0;
    route({
      "GET /equipment/listings": [publicListing],
      "GET /equipment/rentals": () => {
        currentCall += 1;
        if (currentCall === 1) {
          return [myRental({ id: "er-old", listingTitle: "Old Wallet Tractor" })];
        }
        throw new Error("Unauthorized for switched wallet");
      },
    });

    const { rerender } = render(<EquipmentPage />);
    expect(await screen.findByTestId("my-rental-er-old")).toBeInTheDocument();

    wallet.address = RENTER;
    wallet.authenticated = true;
    rerender(<EquipmentPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Unauthorized for switched wallet");
    expect(screen.queryByTestId("my-rental-er-old")).toBeNull();
  });
});

describe("EquipmentPage listing discovery states (#1661)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wallet.address = null;
    wallet.authenticated = false;
    vi.spyOn(window, "alert").mockImplementation(() => {});
  });

  it("shows loading state while fetching and renders listings on success", async () => {
    let resolveListings!: (value: unknown) => void;
    route({
      "GET /equipment/listings": () =>
        new Promise((resolve) => {
          resolveListings = resolve;
        }),
    });

    render(<EquipmentPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading listings...");
    expect(screen.queryByText(/No listings found/i)).toBeNull();

    resolveListings([publicListing]);

    expect(await screen.findByText("Tractor")).toBeInTheDocument();
    expect(screen.queryByText("Loading listings...")).toBeNull();
  });

  it("shows actionable error with retry and never renders empty state on failure", async () => {
    let attempts = 0;
    route({
      "GET /equipment/listings": () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("Backend temporarily unavailable");
        }
        return [publicListing];
      },
    });

    render(<EquipmentPage />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Backend temporarily unavailable");
    expect(screen.queryByText(/No listings found/i)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("Tractor")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows empty state only when listing request succeeds with zero items", async () => {
    route({ "GET /equipment/listings": [] });

    render(<EquipmentPage />);

    expect(await screen.findByText("No listings found in this category.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows loading and error states when changing category filters", async () => {
    let rejectSeed!: (err: Error) => void;
    route({
      "GET /equipment/listings": [publicListing],
      "GET /equipment/listings?listingType=SEED": () =>
        new Promise((_resolve, reject) => {
          rejectSeed = reject;
        }),
    });

    render(<EquipmentPage />);
    expect(await screen.findByText("Tractor")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^SEED$/i }));

    expect(screen.getByRole("status")).toHaveTextContent("Loading listings...");
    expect(screen.queryByText("Tractor")).toBeNull();

    rejectSeed(new Error("Seed listings query failed"));

    expect(await screen.findByRole("alert")).toHaveTextContent("Seed listings query failed");
    expect(screen.queryByText(/No listings found/i)).toBeNull();
  });
});
