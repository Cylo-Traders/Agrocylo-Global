import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WsMessage } from "@/hooks/useWebSocket";

// Issue #1598: a second viewer must see an order complete (and lose the Join
// Pool action) as soon as another participant fills it, driven only by the
// `group_order.updated` WebSocket event — no refetch, no join of their own.

const ws = vi.hoisted(() => ({
  handler: null as ((message: WsMessage) => void) | null,
}));

vi.mock("@/hooks/useWebSocket", () => ({
  useWebSocket: (onMessage: (message: WsMessage) => void) => {
    ws.handler = onMessage;
    return { status: "open", send: vi.fn() };
  },
}));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("@/lib/apiClient", () => {
  class ApiError extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  }
  return { default: api, api, ApiError };
});

import GroupOrdersPage from "../page";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";

function openOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    productName: "Maize Seed",
    currentQuantity: 9,
    targetQuantity: 10,
    pricePerUnit: "5.00",
    expiresAt: "2027-01-31T00:00:00.000Z",
    status: "OPEN",
    ...overrides,
  };
}

function emit(payload: unknown, version = "1") {
  act(() => {
    ws.handler?.({
      version: version as "1",
      type: "group_order.updated",
      payload,
      timestamp: new Date().toISOString(),
    });
  });
}

async function renderOpenOrder(order = openOrder()) {
  api.get.mockResolvedValue({ orders: [order] });
  render(<GroupOrdersPage />);
  await waitFor(() => expect(screen.getByText("Maize Seed")).toBeInTheDocument());
  expect(screen.getByRole("button", { name: /join pool/i })).toBeInTheDocument();
}

describe("GroupOrdersPage live updates (#1598)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ws.handler = null;
  });

  it("marks the order completed and removes Join Pool when a peer fills it", async () => {
    await renderOpenOrder();

    emit({ orderId: ORDER_ID, currentQuantity: 10, targetQuantity: 10, status: "COMPLETED" });

    expect(screen.getByText("10 / 10")).toBeInTheDocument();
    expect(screen.getByText(/status: completed/i)).toBeInTheDocument();
    expect(screen.getByText(/order completed/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join pool/i })).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("derives completion from the quantity when the event carries no status", async () => {
    await renderOpenOrder();

    emit({ orderId: ORDER_ID, currentQuantity: 10 });

    expect(screen.getByText(/order completed/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join pool/i })).not.toBeInTheDocument();
  });

  it("keeps the order open while the live quantity is below target", async () => {
    await renderOpenOrder(openOrder({ currentQuantity: 3 }));

    emit({ orderId: ORDER_ID, currentQuantity: 4, targetQuantity: 10, status: "OPEN" });

    expect(screen.getByText("4 / 10")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /join pool/i })).toBeInTheDocument();
  });

  it("ignores unknown statuses and malformed or unversioned events", async () => {
    await renderOpenOrder(openOrder({ currentQuantity: 3 }));

    emit({ orderId: ORDER_ID, currentQuantity: 5, status: "BOGUS" });
    expect(screen.getByText("5 / 10")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /join pool/i })).toBeInTheDocument();

    emit({ orderId: ORDER_ID, currentQuantity: "10" });
    emit({ orderId: ORDER_ID, currentQuantity: 10 }, "2");
    expect(screen.getByText("5 / 10")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /join pool/i })).toBeInTheDocument();
  });

  it("does not reopen an order that is already completed", async () => {
    api.get.mockResolvedValue({ orders: [openOrder({ currentQuantity: 10, status: "COMPLETED" })] });
    render(<GroupOrdersPage />);
    await waitFor(() => expect(screen.getByText(/order completed/i)).toBeInTheDocument());

    emit({ orderId: ORDER_ID, currentQuantity: 10, status: "OPEN" });

    expect(screen.getByText(/order completed/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join pool/i })).not.toBeInTheDocument();
  });
});
