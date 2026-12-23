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
