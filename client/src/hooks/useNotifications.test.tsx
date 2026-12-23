import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderEventNotification } from "@/services/notification/api";

const api = vi.hoisted(() => ({
  listNotifications: vi.fn(),
  markNotificationsRead: vi.fn(),
  deleteNotificationById: vi.fn(),
  clearAllNotifications: vi.fn(),
}));

vi.mock("@/services/notification/api", () => api);

import { useNotifications } from "./useNotifications";

const WALLET = "GTESTWALLET";

function notification(id: string, isRead: boolean): OrderEventNotification {
  return {
    id,
    walletAddress: WALLET,
    message: `Order update ${id}`,
    orderId: null,
    type: "order_created",
    isRead,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

const items = [
  notification("n1", false),
  notification("n2", false),
  notification("n3", false),
  notification("n4", true),
];

/**
 * Simple in-memory server: the unread total reflects whatever has been marked
 * read through markNotificationsRead.
 */
function mockServer({ failUnreadRefresh = false } = {}) {
  const readIds = new Set(items.filter((n) => n.isRead).map((n) => n.id));
  let initialLoadDone = false;

  api.listNotifications.mockImplementation(
    async (_wallet: string, params: { unreadOnly?: boolean }) => {
      if (params.unreadOnly) {
        if (initialLoadDone && failUnreadRefresh) {
          throw new Error("network down");
        }
        initialLoadDone = true;
        const unread = items.filter((n) => !readIds.has(n.id));
        return { items: unread.slice(0, 1), total: unread.length };
      }
      return {
        items: items.map((n) => ({ ...n, isRead: readIds.has(n.id) })),
        total: items.length,
      };
    },
  );
  api.markNotificationsRead.mockImplementation(async (_wallet: string, ids: string[]) => {
    ids.forEach((id) => readIds.add(id));
    return { count: ids.length };
  });
}

async function renderLoaded() {
  const hook = renderHook(() => useNotifications({ walletAddress: WALLET }));
  await waitFor(() => expect(hook.result.current.notifications).toHaveLength(4));
  expect(hook.result.current.unreadCount).toBe(3);
  return hook;
}

describe("useNotifications unread badge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("decrements the unread total after marking one notification read", async () => {
    mockServer();
    const { result } = await renderLoaded();

    await act(async () => {
      await result.current.markRead(["n1"]);
    });

    expect(api.markNotificationsRead).toHaveBeenCalledWith(WALLET, ["n1"]);
    expect(result.current.unreadCount).toBe(2);
    expect(result.current.notifications.find((n) => n.id === "n1")?.isRead).toBe(true);
  });

  it("clears the unread total after marking all notifications read", async () => {
    mockServer();
    const { result } = await renderLoaded();

    await act(async () => {
      await result.current.markAllRead();
    });

    expect(api.markNotificationsRead).toHaveBeenCalledWith(WALLET, ["n1", "n2", "n3"]);
    expect(result.current.unreadCount).toBe(0);
    expect(result.current.notifications.every((n) => n.isRead)).toBe(true);
  });

  it("decrements from current state when the authoritative refresh fails", async () => {
    mockServer({ failUnreadRefresh: true });
    const { result } = await renderLoaded();

    await act(async () => {
      await result.current.markRead(["n2"]);
    });
    expect(result.current.unreadCount).toBe(2);

    await act(async () => {
      await result.current.markAllRead();
    });
    expect(result.current.unreadCount).toBe(0);
    expect(result.current.error).toBeNull();
  });

  it("does not decrement for notifications that were already read", async () => {
    mockServer({ failUnreadRefresh: true });
    const { result } = await renderLoaded();

    await act(async () => {
      await result.current.markRead(["n4"]);
    });

    expect(result.current.unreadCount).toBe(3);
  });
});
