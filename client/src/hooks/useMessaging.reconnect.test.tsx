import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../types/messaging";

const ME = "GME";
const OTHER = "GOTHER";

const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    listeners,
    emit(event: string, data: unknown) {
      listeners.get(event)?.forEach((cb) => cb(data));
    },
    messagingSocket: {
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn(),
      getConnectionState: vi.fn(() => "connected"),
      on: vi.fn((event: string, cb: (data: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(cb);
        return () => listeners.get(event)?.delete(cb);
      }),
    },
  };
});

const service = vi.hoisted(() => ({
  fetchConversations: vi.fn(),
  fetchMessages: vi.fn(),
  markAsRead: vi.fn(),
}));

vi.mock("../services/messagingService", () => ({
  messagingSocket: socket.messagingSocket,
  fetchConversations: service.fetchConversations,
  fetchMessages: service.fetchMessages,
  markAsRead: service.markAsRead,
  sendMessage: vi.fn(),
  editMessage: vi.fn(),
  deleteMessage: vi.fn(),
  addReaction: vi.fn(),
  searchMessages: vi.fn(),
  sendTypingIndicator: vi.fn(),
}));

vi.mock("./useWallet", () => ({
  useWallet: () => ({ address: ME, authenticated: true }),
}));

vi.mock("../lib/authToken", () => ({
  getAccessToken: () => "token",
  AUTH_TOKEN_CHANGED_EVENT: "auth-token-changed",
}));

import { useMessaging } from "./useMessaging";

function conversation(id: string, unreadCount: number): Conversation {
  return {
    id,
    campaignId: "campaign",
    farmerAddress: OTHER,
    investorAddress: ME,
    participants: [
      { id: OTHER, name: OTHER, role: "farmer" },
      { id: ME, name: ME, role: "investor" },
    ],
    unreadCount,
    isArchived: false,
    isMuted: false,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

function message(id: string, conversationId: string, senderId: string): Message {
  return {
    id,
    conversationId,
    senderId,
    content: `message ${id}`,
    type: "text",
    reactions: [],
    isEdited: false,
    createdAt: new Date("2026-12-02T00:00:00Z"),
    readBy: [],
  };
}

describe("useMessaging socket recovery mark-as-read (#1652)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socket.listeners.clear();
    service.fetchConversations.mockResolvedValue([
      conversation("c1", 0),
      conversation("c2", 3),
    ]);
    service.fetchMessages.mockResolvedValue({ messages: [] });
    service.markAsRead.mockResolvedValue(undefined);
  });

  it("refreshes open thread, calls markAsRead after resync, and preserves unrelated unread counts", async () => {
    const callOrder: string[] = [];

    service.fetchMessages.mockImplementation(async (cid: string) => {
      callOrder.push(`fetchMessages:${cid}`);
      return { messages: [message("missed-1", cid, OTHER)] };
    });
    service.markAsRead.mockImplementation(async (cid: string) => {
      callOrder.push(`markAsRead:${cid}`);
    });
    service.fetchConversations.mockImplementation(async () => {
      callOrder.push("fetchConversations");
      return [conversation("c1", 0), conversation("c2", 4)];
    });

    const { result } = renderHook(() => useMessaging("c1"));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    // Reset recorded calls after initial mount
    callOrder.length = 0;
    service.markAsRead.mockClear();
    service.fetchMessages.mockClear();
    service.fetchConversations.mockClear();

    service.fetchMessages.mockImplementationOnce(async (cid: string) => {
      callOrder.push(`fetchMessages:${cid}`);
      return {
        messages: [
          message("missed-1", cid, OTHER),
          message("missed-2", cid, OTHER),
        ],
      };
    });

    act(() => socket.emit("reconnected", {}));

    await waitFor(() => expect(service.fetchConversations).toHaveBeenCalledTimes(1));

    expect(callOrder).toEqual([
      "fetchMessages:c1",
      "markAsRead:c1",
      "fetchConversations",
    ]);
    expect(service.markAsRead).toHaveBeenCalledTimes(1);
    expect(service.markAsRead).toHaveBeenCalledWith("c1");
    expect(result.current.messages.map((m) => m.id)).toEqual(["missed-1", "missed-2"]);
    expect(result.current.conversations.find((c) => c.id === "c1")?.unreadCount).toBe(0);
    expect(result.current.conversations.find((c) => c.id === "c2")?.unreadCount).toBe(4);
  });

  it("does not mark any conversation read when reconnecting without an active conversation", async () => {
    const { result } = renderHook(() => useMessaging());
    await waitFor(() => expect(result.current.conversations).toHaveLength(2));

    service.markAsRead.mockClear();
    service.fetchMessages.mockClear();
    service.fetchConversations.mockClear();

    service.fetchConversations.mockResolvedValueOnce([
      conversation("c1", 2),
      conversation("c2", 5),
    ]);

    act(() => socket.emit("reconnected", {}));

    await waitFor(() => {
      expect(result.current.conversations.find((c) => c.id === "c1")?.unreadCount).toBe(2);
      expect(result.current.conversations.find((c) => c.id === "c2")?.unreadCount).toBe(5);
    });
    expect(service.markAsRead).not.toHaveBeenCalled();
    expect(service.fetchMessages).not.toHaveBeenCalled();
  });
});
