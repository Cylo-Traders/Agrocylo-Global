import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));

vi.mock('../lib/apiHelper', () => ({ apiRequest }));

import {
  fetchConversations,
  fetchMessages,
  messagingSocket,
  reportMessage,
  searchMessages,
  sendMessage,
} from './messagingService';

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(readonly url: string | URL) {
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close'));
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  receive(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

describe('messaging API contract', () => {
  beforeEach(() => {
    apiRequest.mockReset();
    messagingSocket.disconnect();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  it('loads wallet conversations and maps their real wallet identities', async () => {
    apiRequest.mockResolvedValueOnce([{
      id: 'conversation-id',
      campaignId: 'campaign-id',
      farmerAddress: 'GFarmer',
      investorAddress: 'GInvestor',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      lastMessage: null,
    }]);

    const conversations = await fetchConversations();

    expect(apiRequest).toHaveBeenCalledWith('/api/v1/conversations');
    expect(conversations[0].participants.map(({ id }) => id)).toEqual(['GFarmer', 'GInvestor']);
    expect(conversations[0].lastMessage).toBeUndefined();
  });

  it('populates per-participant unread counts from the conversation summary', async () => {
    const base = {
      campaignId: 'campaign-id',
      farmerAddress: 'GFarmer',
      investorAddress: 'GInvestor',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      isArchived: false,
      lastMessage: null,
    };
    apiRequest.mockResolvedValueOnce([
      { ...base, id: 'unread', unreadCount: 3 },
      { ...base, id: 'read', unreadCount: 0 },
      { ...base, id: 'legacy' },
      { ...base, id: 'invalid', unreadCount: -1 },
    ]);

    const conversations = await fetchConversations();

    expect(conversations.map(({ id, unreadCount }) => [id, unreadCount])).toEqual([
      ['unread', 3],
      ['read', 0],
      ['legacy', 0],
      ['invalid', 0],
    ]);
  });

  it('returns an empty conversation list and preserves unauthorized errors', async () => {
    apiRequest.mockResolvedValueOnce([]);
    await expect(fetchConversations()).resolves.toEqual([]);

    const unauthorized = new Error('Unauthorized');
    apiRequest.mockRejectedValueOnce(unauthorized);
    await expect(fetchConversations()).rejects.toBe(unauthorized);
  });

  it('loads messages and sends text as the server-supported JSON body', async () => {
    apiRequest.mockResolvedValueOnce({
      messages: [{
        id: 'message-id',
        conversationId: 'conversation-id',
        senderAddress: 'GInvestor',
        content: 'Hello',
        createdAt: '2026-01-02T00:00:00.000Z',
      }],
      nextCursor: undefined,
    });
    const history = await fetchMessages('conversation-id');
    expect(apiRequest).toHaveBeenCalledWith('/api/v1/conversations/conversation-id/messages?limit=20');
    expect(history.messages[0].senderId).toBe('GInvestor');

    apiRequest.mockResolvedValueOnce({
      id: 'sent-id',
      conversationId: 'conversation-id',
      senderAddress: 'GInvestor',
      content: 'Hello',
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    const sent = await sendMessage('conversation-id', 'Hello');
    expect(apiRequest).toHaveBeenLastCalledWith('/api/v1/conversations/conversation-id/messages', {
      method: 'POST',
      body: { content: 'Hello' },
    });
    expect(sent.senderId).toBe('GInvestor');
    expect(sent.content).toBe('Hello');
  });

  it('authenticates /ws, maps versioned events, and replaces credentials safely', () => {
    const received = vi.fn();
    const unsubscribe = messagingSocket.on('message.received', received);
    messagingSocket.connect('first-token');
    const first = MockWebSocket.instances[0];
    expect(new URL(first.url).pathname).toBe('/ws');
    first.open();
    expect(first.sent).toEqual([JSON.stringify({ type: 'auth', token: 'first-token' })]);
    first.receive({
      version: '1',
      type: 'message.received',
      timestamp: '2026-01-02T00:00:00.000Z',
      payload: {
        id: 'm1',
        conversationId: 'c1',
        senderAddress: 'GWallet',
        content: 'hello',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    });
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ senderId: 'GWallet' }));

    messagingSocket.connect('second-token');
    expect(first.closed).toBe(true);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.instances[1].sent).toHaveLength(0);
    unsubscribe();
  });

  it('reconnects after closure using the latest token', () => {
    vi.useFakeTimers();
    messagingSocket.connect('latest-token');
    const first = MockWebSocket.instances[0];
    first.open();
    first.close();
    vi.advanceTimersByTime(2000);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(new URL(MockWebSocket.instances[1].url).pathname).toBe('/ws');
    messagingSocket.disconnect();
    vi.useRealTimers();
  });

  it('reports a message using the server route and reason body', async () => {
    apiRequest.mockResolvedValueOnce({
      id: 'report-id',
      messageId: 'message-id',
      reporterAddress: 'ginvestor',
      reason: 'Spam solicitation',
    });

    await reportMessage('conversation-id', 'message-id', 'Spam solicitation');

    expect(apiRequest).toHaveBeenCalledWith(
      '/api/v1/conversations/conversation-id/messages/message-id/report',
      {
        method: 'POST',
        body: { reason: 'Spam solicitation' },
      },
    );
  });

  it('propagates errors when reporting a message fails', async () => {
    const failure = new Error('Report failed');
    apiRequest.mockRejectedValueOnce(failure);

    await expect(
      reportMessage('conversation-id', 'message-id', 'Abusive content'),
    ).rejects.toBe(failure);
  });

  it('maps the paginated message-search envelope and forwards cursor/limit (#1653 #1654)', async () => {
    apiRequest.mockResolvedValueOnce({
      messages: [
        {
          id: 'm-1',
          conversationId: 'conversation-id',
          senderAddress: 'GFarmer',
          content: 'Harvest update',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      nextCursor: 'm-1',
      totalCount: 3,
    });

    const page1 = await searchMessages('conversation-id', 'harvest');

    expect(apiRequest).toHaveBeenCalledWith(
      '/api/v1/conversations/conversation-id/messages/search?q=harvest',
    );
    expect(page1).toEqual({
      messages: [
        expect.objectContaining({
          id: 'm-1',
          senderId: 'GFarmer',
          content: 'Harvest update',
        }),
      ],
      nextCursor: 'm-1',
      totalCount: 3,
    });

    apiRequest.mockResolvedValueOnce({
      messages: [
        {
          id: 'm-2',
          conversationId: 'conversation-id',
          senderAddress: 'GInvestor',
          content: 'Harvest confirmed',
          createdAt: '2026-01-03T00:00:00.000Z',
        },
      ],
      totalCount: 3,
    });

    const page2 = await searchMessages('conversation-id', 'harvest', 'm-1', 10);

    expect(apiRequest).toHaveBeenLastCalledWith(
      '/api/v1/conversations/conversation-id/messages/search?q=harvest&cursor=m-1&limit=10',
    );
    expect(page2.messages).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();
    expect(page2.totalCount).toBe(3);
  });
});
