import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { reportMessageMock } = vi.hoisted(() => ({ reportMessageMock: vi.fn() }));

const hookState: any = {};
vi.mock('../../hooks/useMessaging', () => ({ useMessaging: () => hookState }));
vi.mock('../../hooks/useWallet', () => ({ useWallet: () => ({ address: 'gme' }) }));
vi.mock('../../services/messagingService', () => ({
  blockUser: vi.fn(),
  muteConversation: vi.fn(),
  archiveConversation: vi.fn(),
  reportMessage: reportMessageMock,
}));
vi.mock('../../components/ConversationList', () => ({ default: (p: any) => createElement('div', { 'data-testid': 'list', 'data-error': p.error ?? '', 'data-loading': String(!!p.isLoading) }, p.error ? createElement('button', { onClick: p.onRetry }, 'retry-list') : 'list') }));
vi.mock('../../components/ChatWindow', () => ({
  default: (p: any) => createElement(
    'div',
    { 'data-testid': 'chat', 'data-error': p.error ?? '' },
    p.error ? createElement('button', { onClick: p.onRetry }, 'retry-thread') : 'chat',
    p.onReport ? createElement('button', { onClick: () => { void p.onReport('m1', 'Spam'); } }, 'trigger-report') : null,
  ),
}));

import MessagesPage from './page';

const roots: Root[] = [];
afterEach(() => { for (const r of roots.splice(0)) act(() => r.unmount()); document.body.innerHTML = ''; vi.clearAllMocks(); });

function render(ui: React.ReactElement) {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container); roots.push(root); act(() => root.render(ui)); return container;
}

describe('MessagesPage errors/retry', () => {
  it('shows list error and retries conversations', async () => {
    const refreshConversations = vi.fn();
    Object.assign(hookState, {
      conversations: [], messages: [], currentConversation: undefined, isLoading: false, isLoadingConversations: false,
      conversationsError: 'Failed to load conversations', messagesError: null, hasMore: false, typingUsers: new Set(),
      loadMore: vi.fn(), sendMessage: vi.fn(), editMessage: vi.fn(), deleteMessage: vi.fn(), addReaction: vi.fn(), sendTyping: vi.fn(),
      searchMessages: vi.fn(), refreshConversations, retryMessages: vi.fn(),
    });
    const c = render(createElement(MessagesPage));
    expect(c.querySelector('[data-testid="list"]')?.getAttribute('data-error')).toBe('Failed to load conversations');
    const btn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'retry-list');
    await act(async () => { btn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(refreshConversations).toHaveBeenCalled();
  });

  it('shows thread error and retries messages', async () => {
    const retryMessages = vi.fn();
    Object.assign(hookState, {
      conversations: [{ id: 'c1', participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }], unreadCount: 0, isMuted: false, isArchived: false, createdAt: new Date(), updatedAt: new Date() }],
      messages: [], currentConversation: { id: 'c1', participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }], unreadCount: 0, isMuted: false, isArchived: false, createdAt: new Date(), updatedAt: new Date() },
      isLoading: false, isLoadingConversations: false, conversationsError: null, messagesError: 'Failed to load messages', hasMore: false, typingUsers: new Set(),
      loadMore: vi.fn(), sendMessage: vi.fn(), editMessage: vi.fn(), deleteMessage: vi.fn(), addReaction: vi.fn(), sendTyping: vi.fn(),
      searchMessages: vi.fn(), refreshConversations: vi.fn(), retryMessages,
    });
    const c = render(createElement(MessagesPage, { initialConversationId: 'c1' }));
    expect(c.querySelector('[data-testid="chat"]')?.getAttribute('data-error')).toBe('Failed to load messages');
    const btn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'retry-thread');
    await act(async () => { btn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(retryMessages).toHaveBeenCalled();
  });

  it('wires onReport from ChatWindow to reportMessage for the active conversation', async () => {
    reportMessageMock.mockResolvedValueOnce(undefined);
    Object.assign(hookState, {
      conversations: [{ id: 'c1', participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }], unreadCount: 0, isMuted: false, isArchived: false, createdAt: new Date(), updatedAt: new Date() }],
      messages: [], currentConversation: { id: 'c1', participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }], unreadCount: 0, isMuted: false, isArchived: false, createdAt: new Date(), updatedAt: new Date() },
      isLoading: false, isLoadingConversations: false, conversationsError: null, messagesError: null, hasMore: false, typingUsers: new Set(),
      loadMore: vi.fn(), sendMessage: vi.fn(), editMessage: vi.fn(), deleteMessage: vi.fn(), addReaction: vi.fn(), sendTyping: vi.fn(),
      searchMessages: vi.fn(), refreshConversations: vi.fn(), retryMessages: vi.fn(),
    });
    const c = render(createElement(MessagesPage, { initialConversationId: 'c1' }));
    const btn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'trigger-report');
    expect(btn).toBeTruthy();
    await act(async () => { btn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(reportMessageMock).toHaveBeenCalledWith('c1', 'm1', 'Spam');
  });
});
