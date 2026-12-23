import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../types/messaging";

const WALLET_A = "GWALLETA";
const WALLET_B = "GWALLETB";
const OTHER = "GOTHER";

const walletState = vi.hoisted(() => ({
  address: "GWALLETA" as string | null,
  authenticated: true,
}));

const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    listeners,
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
  useWallet: () => ({
    address: walletState.address,
    authenticated: walletState.authenticated,
  }),
}));

vi.mock("../lib/authToken", () => ({
  getAccessToken: () => (walletState.authenticated ? "token" : null),
  AUTH_TOKEN_CHANGED_EVENT: "auth-token-changed",
}));

import { useMessaging } from "./useMessaging";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConversation(id: string, owner: string): Conversation {
  return {
    id,
    campaignId: "campaign-1",
    farmerAddress: OTHER,
    investorAddress: owner,
    participants: [
      { id: OTHER, name: OTHER, role: "farmer" },
      { id: owner, name: owner, role: "investor" },
    ],
    unreadCount: 1,
    isArchived: false,
    isMuted: false,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

function makeMessage(id: string, conversationId: string, senderId: string): Message {
  return {
    id,
    conversationId,
    senderId,
    content: `msg ${id}`,
    type: "text",
    reactions: [],
    isEdited: false,
    createdAt: new Date("2026-12-02T00:00:00Z"),
    readBy: [],
  };
}

describe("useMessaging wallet session isolation (#1655)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socket.listeners.clear();
    walletState.address = WALLET_A;
    walletState.authenticated = true;
    service.markAsRead.mockResolvedValue(undefined);
  });

  it("clears Wallet A state on switch to Wallet B and ignores delayed Wallet A responses and errors", async () => {
    const convA = makeDeferred<Conversation[]>();
    const msgA = makeDeferred<{ messages: Message[]; nextCursor?: string }>();
    const convB = makeDeferred<Conversation[]>();
    const msgB = makeDeferred<{ messages: Message[]; nextCursor?: string }>();

    service.fetchConversations
      .mockReturnValueOnce(convA.promise)
      .mockReturnValueOnce(convB.promise);
    service.fetchMessages
      .mockReturnValueOnce(msgA.promise)
      .mockReturnValueOnce(msgB.promise);

    const { result, rerender } = renderHook(() => useMessaging("conv-shared"));

    // Switch from Wallet A to Wallet B while Wallet A's requests are still in-flight.
    walletState.address = WALLET_B;
    rerender();

    expect(result.current.conversations).toEqual([]);
    expect(result.current.messages).toEqual([]);

    // Resolve Wallet B first.
    await act(async () => {
      convB.resolve([makeConversation("conv-b", WALLET_B)]);
      msgB.resolve({ messages: [makeMessage("m-b", "conv-shared", WALLET_B)] });
      await Promise.all([convB.promise, msgB.promise]);
    });

    await waitFor(() => {
      expect(result.current.conversations.map((c) => c.id)).toEqual(["conv-b"]);
      expect(result.current.messages.map((m) => m.id)).toEqual(["m-b"]);
    });

    // Now delayed Wallet A requests resolve/reject — they must NOT overwrite Wallet B state or errors.
    await act(async () => {
      convA.resolve([makeConversation("conv-a", WALLET_A)]);
      msgA.reject(new Error("Wallet A stale failure"));
      await Promise.allSettled([convA.promise, msgA.promise]);
    });

    expect(result.current.conversations.map((c) => c.id)).toEqual(["conv-b"]);
    expect(result.current.messages.map((m) => m.id)).toEqual(["m-b"]);
    expect(result.current.conversationsError).toBeNull();
    expect(result.current.messagesError).toBeNull();
  });

  it("clears inbox and thread on disconnect and ignores delayed responses from prior session", async () => {
    const convA = makeDeferred<Conversation[]>();
    const msgA = makeDeferred<{ messages: Message[]; nextCursor?: string }>();

    service.fetchConversations.mockReturnValueOnce(convA.promise);
    service.fetchMessages.mockReturnValueOnce(msgA.promise);

    const { result, rerender } = renderHook(() => useMessaging("conv-a"));

    // Disconnect while Wallet A's requests are still pending.
    walletState.authenticated = false;
    walletState.address = null;
    rerender();

    expect(result.current.conversations).toEqual([]);
    expect(result.current.messages).toEqual([]);
    expect(result.current.conversationsError).toBeNull();
    expect(result.current.messagesError).toBeNull();

    // Delayed responses/errors from Wallet A arrive after disconnect.
    await act(async () => {
      convA.resolve([makeConversation("conv-a", WALLET_A)]);
      msgA.resolve({ messages: [makeMessage("m-a", "conv-a", WALLET_A)] });
      await Promise.all([convA.promise, msgA.promise]);
    });

    expect(result.current.conversations).toEqual([]);
    expect(result.current.messages).toEqual([]);
    expect(result.current.conversationsError).toBeNull();
    expect(result.current.messagesError).toBeNull();
  });
});
