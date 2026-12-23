import type { Message, Conversation } from '../types/messaging';
import { apiRequest } from '../lib/apiHelper';
import { API_BASE_URL } from '../lib/apiConfig';

const CONVERSATIONS_API = '/api/v1/conversations';

interface WebSocketPayload {
  version: string;
  type: string;
  payload: unknown;
  timestamp: string;
}

type WebSocketListener<T = unknown> = (data: T) => void;

export type MessagingConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed';

//  WebSocket Connection

class MessagingWebSocket {
  private ws: WebSocket | null = null;
  private token: string | null = null;
  private generation = 0;
  private listeners: Map<string, Set<WebSocketListener<unknown>>> = new Map();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private connectionState: MessagingConnectionState = 'disconnected';
  private hasConnected = false;
  private onlineListenerAttached = false;
  private readonly handleOnline = () => {
    if (!this.token) return;
    if (this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.retry();
  };

  getConnectionState(): MessagingConnectionState {
    return this.connectionState;
  }

  private setConnectionState(state: MessagingConnectionState) {
    if (this.connectionState === state) return;
    this.connectionState = state;
    this.emit('connection.state', state);
  }

  private attachOnlineListener() {
    if (this.onlineListenerAttached) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    window.addEventListener('online', this.handleOnline);
    this.onlineListenerAttached = true;
  }

  private detachOnlineListener() {
    if (!this.onlineListenerAttached) return;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this.handleOnline);
    }
    this.onlineListenerAttached = false;
  }

  connect(token: string) {
    if (!token) {
      this.disconnect();
      return;
    }
    if (this.token === token && this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

    const tokenChanged = this.token !== token;
    this.clearReconnectTimer();
    if (tokenChanged) {
      this.reconnectAttempts = 0;
      this.hasConnected = false;
    }
    this.token = token;
    this.attachOnlineListener();
    const generation = ++this.generation;
    this.setConnectionState(this.hasConnected || this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
    this.ws?.close();
    const endpoint = new URL(API_BASE_URL, window.location.href);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    endpoint.pathname = '/ws';
    endpoint.search = '';
    const ws = new WebSocket(endpoint);
    this.ws = ws;

    ws.onopen = () => {
      if (generation !== this.generation) {
        ws.close();
        return;
      }
      ws.send(JSON.stringify({ type: 'auth', token }));
      const isReconnect = this.hasConnected;
      this.hasConnected = true;
      this.reconnectAttempts = 0;
      this.setConnectionState('connected');
      this.emit('connected', {});
      if (isReconnect) this.emit('reconnected', {});
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as WebSocketPayload;
        if (data.version !== '1' || typeof data.type !== 'string') return;
        const payload = data.type.startsWith('message.') &&
          data.type !== 'message.deleted' &&
          data.type !== 'message.typing'
          ? mapMessage(data.payload as ApiMessage)
          : data.payload;
        this.emit(data.type, payload);
      } catch (err) {
        console.error('Failed to parse WebSocket message:', err);
      }
    };

    ws.onclose = () => {
      if (generation === this.generation && this.token === token) this.attemptReconnect();
    };

    ws.onerror = (error) => {
      console.error('WebSocket error:', error);
      this.emit('error', error);
    };
  }

  /** Explicit user-triggered reconnect, also used when the browser comes back online. */
  retry() {
    if (!this.token) return;
    if (this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.connect(this.token);
  }

  private attemptReconnect() {
    if (!this.token) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.setConnectionState('failed');
      return;
    }
    this.reconnectAttempts++;
    this.setConnectionState('reconnecting');
    const generation = this.generation;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (generation === this.generation && this.token) this.connect(this.token);
    }, Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000));
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  on<T = unknown>(event: string, callback: WebSocketListener<T>) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback as WebSocketListener<unknown>);

    return () => this.off(event, callback);
  }

  off<T = unknown>(event: string, callback: WebSocketListener<T>) {
    this.listeners.get(event)?.delete(callback as WebSocketListener<unknown>);
  }

  private emit<T = unknown>(event: string, data: T) {
    this.listeners.get(event)?.forEach(cb => cb(data));
  }

  send(type: string, payload: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      if (type === 'typing' && typeof payload === 'object' && payload !== null) {
        this.ws.send(JSON.stringify({ type, ...payload }));
      }
    }
  }

  disconnect() {
    this.clearReconnectTimer();
    this.detachOnlineListener();
    this.token = null;
    this.reconnectAttempts = 0;
    this.hasConnected = false;
    this.generation++;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setConnectionState('disconnected');
  }
}

export const messagingSocket = new MessagingWebSocket();

//  REST API Methods 

export async function fetchConversations(): Promise<Conversation[]> {
  const conversations = await apiRequest<{
    id: string;
    campaignId: string;
    farmerAddress: string;
    investorAddress: string;
    createdAt: string;
    updatedAt: string;
    isArchived: boolean;
    lastMessage: ApiMessage | null;
    // Unread messages for the authenticated participant only, derived on the
    // server from that participant's own read state.
    unreadCount?: number;
  }[]>(CONVERSATIONS_API);
  return conversations.map((conversation) => {
    const participants = [
      { id: conversation.farmerAddress, name: conversation.farmerAddress, role: 'farmer' as const },
      { id: conversation.investorAddress, name: conversation.investorAddress, role: 'investor' as const },
    ];
    const lastMessage = conversation.lastMessage
      ? mapMessage(conversation.lastMessage)
      : undefined;
    return {
      ...conversation,
      createdAt: new Date(conversation.createdAt),
      updatedAt: new Date(conversation.updatedAt),
      participants,
      lastMessage,
      unreadCount: normalizeUnreadCount(conversation.unreadCount),
      isMuted: false,
    };
  });
}

function normalizeUnreadCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

interface ApiMessage {
  id: string;
  conversationId: string;
  senderAddress: string;
  content: string;
  createdAt: string;
  editedAt?: string | null;
  deletedAt?: string | null;
}

function mapMessage(message: ApiMessage): Message {
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.senderAddress,
    content: message.content,
    type: 'text',
    reactions: [],
    isEdited: Boolean(message.editedAt),
    ...(message.editedAt ? { editedAt: new Date(message.editedAt) } : {}),
    createdAt: new Date(message.createdAt),
    readBy: [],
  };
}

export async function fetchMessages(
  conversationId: string,
  cursor?: string,
  limit = 20
): Promise<{ messages: Message[]; nextCursor?: string }> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.append('cursor', cursor);
  
  const result = await apiRequest<{ messages: ApiMessage[]; nextCursor?: string }>(
    `${CONVERSATIONS_API}/${conversationId}/messages?${params}`,
  );
  return { ...result, messages: result.messages.map(mapMessage) };
}

export async function sendMessage(
  conversationId: string,
  content: string,
): Promise<Message> {
  const message = await apiRequest<ApiMessage>(
    `${CONVERSATIONS_API}/${conversationId}/messages`,
    { method: 'POST', body: { content } },
  );
  return mapMessage(message);
}

export async function editMessage(
  conversationId: string,
  messageId: string,
  newContent: string
): Promise<Message> {
  const message = await apiRequest<ApiMessage>(
    `${CONVERSATIONS_API}/${conversationId}/messages/${messageId}`,
    { method: 'PATCH', body: { content: newContent } },
  );
  return mapMessage(message);
}

export async function deleteMessage(
  conversationId: string,
  messageId: string
): Promise<void> {
  await apiRequest(`${CONVERSATIONS_API}/${conversationId}/messages/${messageId}`, { method: 'DELETE' });
}

export async function addReaction(
  conversationId: string,
  messageId: string,
  emoji: string
): Promise<void> {
  await apiRequest(`${CONVERSATIONS_API}/${conversationId}/messages/${messageId}/reactions`, {
    method: 'POST',
    body: { emoji },
  });
}

export async function markAsRead(conversationId: string): Promise<void> {
  await apiRequest(`${CONVERSATIONS_API}/${conversationId}/read`, { method: 'POST' });
}

export interface MessageSearchResult {
  messages: Message[];
  nextCursor?: string;
  totalCount?: number;
}

export async function searchMessages(
  conversationId: string,
  query: string,
  cursor?: string,
  limit?: number,
): Promise<MessageSearchResult> {
  const params = new URLSearchParams({ q: query });
  if (cursor) params.set('cursor', cursor);
  if (limit !== undefined) params.set('limit', String(limit));
  const response = await apiRequest<{
    messages: ApiMessage[];
    nextCursor?: string;
    totalCount?: number;
  }>(`${CONVERSATIONS_API}/${conversationId}/messages/search?${params.toString()}`);
  return {
    messages: response.messages.map(mapMessage),
    ...(response.nextCursor ? { nextCursor: response.nextCursor } : {}),
    ...(typeof response.totalCount === 'number' ? { totalCount: response.totalCount } : {}),
  };
}

// Admin Actions 

export async function blockUser(conversationId: string, userId: string): Promise<void> {
  await apiRequest(`${CONVERSATIONS_API}/${conversationId}/block`, {
    method: 'POST',
    body: { blockedAddress: userId },
  });
}

export async function unblockUser(conversationId: string, userId: string): Promise<void> {
  await apiRequest(`${CONVERSATIONS_API}/${conversationId}/unblock`, { method: 'POST', body: { blockedAddress: userId } });
}

export async function archiveConversation(conversationId: string): Promise<void> {
  await apiRequest(`${CONVERSATIONS_API}/${conversationId}/archive`, { method: 'POST' });
}

export async function reportMessage(
  conversationId: string,
  messageId: string,
  reason: string
): Promise<void> {
  await apiRequest(
    `${CONVERSATIONS_API}/${conversationId}/messages/${messageId}/report`,
    { method: 'POST', body: { reason } },
  );
}

// Typing Indicators 

export function sendTypingIndicator(conversationId: string, isTyping: boolean) {
  messagingSocket.send('typing', { conversationId, isTyping });
}

// Push Notifications 

export async function requestNotificationPermission(): Promise<boolean> {
  if (!('Notification' in window)) return false;
  
  const permission = await Notification.requestPermission();
  return permission === 'granted';
}

export function showNotification(title: string, options: NotificationOptions) {
  if (Notification.permission === 'granted') {
    new Notification(title, options);
  }
}
