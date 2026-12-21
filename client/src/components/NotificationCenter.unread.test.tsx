import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderEventNotification } from "@/services/notification/api";

// Issue #1596: the unread badge must update right after marking one or all
// notifications read, without a page reload.

const api = vi.hoisted(() => ({
  listNotifications: vi.fn(),
  markNotificationsRead: vi.fn(),
  deleteNotificationById: vi.fn(),
  clearAllNotifications: vi.fn(),
}));

vi.mock("@/services/notification/api", () => api);

import { NotificationCenter } from "./NotificationCenter";

const WALLET = "GTESTWALLET";

function notification(id: string): OrderEventNotification {
  return {
    id,
    walletAddress: WALLET,
    message: `Order ${id} was created`,
    orderId: null,
    type: "order_created",
    isRead: false,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

const items = [notification("n1"), notification("n2"), notification("n3")];

function mockServer() {
  const readIds = new Set<string>();
  api.listNotifications.mockImplementation(
    async (_wallet: string, params: { unreadOnly?: boolean }) => {
      const current = items.map((n) => ({ ...n, isRead: readIds.has(n.id) }));
      if (params.unreadOnly) {
        const unread = current.filter((n) => !n.isRead);
        return { items: unread.slice(0, 1), total: unread.length };
      }
      return { items: current, total: current.length };
    },
  );
  api.markNotificationsRead.mockImplementation(async (_wallet: string, ids: string[]) => {
    ids.forEach((id) => readIds.add(id));
    return { count: ids.length };
  });
}

function headerBadge() {
  const title = screen.getByText("Notifications");
  return title.parentElement as HTMLElement;
}

describe("NotificationCenter unread badge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockServer();
  });

  it("updates the badge after marking a single notification read", async () => {
    render(<NotificationCenter walletAddress={WALLET} />);
    await waitFor(() => expect(within(headerBadge()).getByText("3")).toBeInTheDocument());

    fireEvent.click(screen.getAllByRole("button", { name: "Mark notification as read" })[0]);

    await waitFor(() => expect(within(headerBadge()).getByText("2")).toBeInTheDocument());
    expect(screen.getByText("2 unread")).toBeInTheDocument();
  });

  it("clears the badge after marking all notifications read", async () => {
    render(<NotificationCenter walletAddress={WALLET} />);
    await waitFor(() => expect(within(headerBadge()).getByText("3")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));

    await waitFor(() => expect(within(headerBadge()).queryByText(/\d/)).toBeNull());
    expect(screen.queryByText(/unread$/)).toBeNull();
    expect(api.markNotificationsRead).toHaveBeenCalledWith(WALLET, ["n1", "n2", "n3"]);
  });
});
