import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../types/messaging";

// Issue #1594: inbox unread state comes from the authenticated participant's
// read position, grows when the other participant sends a message, and clears
// once the conversation has been read.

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
    content: `hello ${id}`,
    type: "text",
    reactions: [],
    isEdited: false,
    createdAt: new Date("2026-12-02T00:00:00Z"),
    readBy: [],
  };
}

function unreadOf(conversations: Conversation[], id: string) {
  return conversations.find((c) => c.id === id)?.unreadCount;
}

describe("useMessaging inbox unread state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socket.listeners.clear();
    service.fetchConversations.mockResolvedValue([conversation("c1", 2), conversation("c2", 0)]);
    service.fetchMessages.mockResolvedValue({ messages: [] });
    service.markAsRead.mockResolvedValue(undefined);
  });

  it("shows the server-provided unread count for each conversation", async () => {
    const { result } = renderHook(() => useMessaging());
    await waitFor(() => expect(result.current.conversations).toHaveLength(2));

    expect(unreadOf(result.current.conversations, "c1")).toBe(2);
    expect(unreadOf(result.current.conversations, "c2")).toBe(0);
  });

  it("increments unread when the other participant sends to a closed conversation", async () => {
    const { result } = renderHook(() => useMessaging());
    await waitFor(() => expect(result.current.conversations).toHaveLength(2));

    act(() => socket.emit("message.received", message("m1", "c2", OTHER)));

    expect(unreadOf(result.current.conversations, "c2")).toBe(1);
    expect(result.current.conversations[0].id).toBe("c2");
    expect(result.current.conversations[0].lastMessage?.id).toBe("m1");
    expect(unreadOf(result.current.conversations, "c1")).toBe(2);
  });

  it("does not count the current participant's own messages", async () => {
    const { result } = renderHook(() => useMessaging());
    await waitFor(() => expect(result.current.conversations).toHaveLength(2));

    act(() => socket.emit("message.received", message("m2", "c2", ME.toLowerCase())));

    expect(unreadOf(result.current.conversations, "c2")).toBe(0);
  });

  it("clears unread after opening and reading a conversation", async () => {
    const { result, rerender } = renderHook(({ id }: { id?: string }) => useMessaging(id), {
      initialProps: {},
    });
    await waitFor(() => expect(unreadOf(result.current.conversations, "c1")).toBe(2));

    rerender({ id: "c1" });

    await waitFor(() => expect(service.markAsRead).toHaveBeenCalledWith("c1"));
    await waitFor(() => expect(unreadOf(result.current.conversations, "c1")).toBe(0));
  });

  it("keeps the open conversation read while new messages arrive", async () => {
    const { result } = renderHook(() => useMessaging("c1"));
    await waitFor(() => expect(unreadOf(result.current.conversations, "c1")).toBe(0));

    act(() => socket.emit("message.received", message("m3", "c1", OTHER)));

    expect(unreadOf(result.current.conversations, "c1")).toBe(0);
    await waitFor(() => expect(service.markAsRead).toHaveBeenCalledTimes(2));
  });

  it("keeps the badge when marking read fails", async () => {
    service.markAsRead.mockRejectedValue(new Error("offline"));
    const { result, rerender } = renderHook(({ id }: { id?: string }) => useMessaging(id), {
      initialProps: {},
    });
    await waitFor(() => expect(unreadOf(result.current.conversations, "c1")).toBe(2));

    rerender({ id: "c2" });
    await waitFor(() => expect(service.markAsRead).toHaveBeenCalledWith("c2"));

    expect(unreadOf(result.current.conversations, "c1")).toBe(2);
  });

  it("refreshes the inbox when a message arrives for an unknown conversation", async () => {
    const { result } = renderHook(() => useMessaging());
    await waitFor(() => expect(result.current.conversations).toHaveLength(2));
    service.fetchConversations.mockResolvedValue([
      conversation("c1", 2),
      conversation("c2", 0),
      conversation("c3", 1),
    ]);

    act(() => socket.emit("message.received", message("m4", "c3", OTHER)));

    await waitFor(() => expect(unreadOf(result.current.conversations, "c3")).toBe(1));
  });
});
