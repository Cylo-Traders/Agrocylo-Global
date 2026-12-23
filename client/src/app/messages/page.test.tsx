import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { reportMessageMock, archiveMock } = vi.hoisted(() => ({ reportMessageMock: vi.fn(), archiveMock: vi.fn() }));

const hookState: any = {};
vi.mock('../../hooks/useMessaging', () => ({ useMessaging: () => hookState }));
vi.mock('../../hooks/useWallet', () => ({ useWallet: () => ({ address: 'gme' }) }));
vi.mock('../../services/messagingService', () => ({
  blockUser: vi.fn(),
  archiveConversation: archiveMock,
  reportMessage: reportMessageMock,
}));
vi.mock('../../components/ConversationList', () => ({
  default: (p: any) => createElement(
    'div',
    { 'data-testid': 'list', 'data-error': p.error ?? '', 'data-loading': String(!!p.isLoading) },
    p.error ? createElement('button', { onClick: p.onRetry }, 'retry-list') : 'list',
    createElement('button', { onClick: () => p.onSelect('c1') }, 'select-c1'),
    createElement('button', { onClick: () => p.onArchive?.('c1') }, 'archive-c1'),
  ),
}));
vi.mock('../../components/ChatWindow', () => ({
  default: (p: any) => createElement(
    'div',
    { 'data-testid': 'chat', 'data-error': p.error ?? '' },
    p.error ? createElement('button', { onClick: p.onRetry }, 'retry-thread') : 'chat',
    p.onBack ? createElement('button', { onClick: p.onBack }, 'back-to-list') : null,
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

  it('uses single-pane mobile navigation to open and exit a conversation', async () => {
    const conv = {
      id: 'c1',
      participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }],
      unreadCount: 0,
      isMuted: false,
      isArchived: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    Object.assign(hookState, {
      conversations: [conv],
      messages: [],
      currentConversation: conv,
      isLoading: false,
      isLoadingConversations: false,
      conversationsError: null,
      messagesError: null,
      hasMore: false,
      typingUsers: new Set(),
      loadMore: vi.fn(),
      sendMessage: vi.fn(),
      editMessage: vi.fn(),
      deleteMessage: vi.fn(),
      addReaction: vi.fn(),
      sendTyping: vi.fn(),
      searchMessages: vi.fn(),
      refreshConversations: vi.fn(),
      retryMessages: vi.fn(),
    });

    const c = render(createElement(MessagesPage));
    const listPane = c.querySelector('[data-testid="conversation-list-pane"]');
    const chatPane = c.querySelector('[data-testid="chat-thread-pane"]');

    expect(listPane?.className).toContain('w-full');
    expect(listPane?.className).not.toContain('hidden md:block');
    expect(chatPane?.className).toContain('hidden md:flex');

    const selectBtn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'select-c1');
    await act(async () => { selectBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    expect(listPane?.className).toContain('hidden md:block');
    expect(chatPane?.className).not.toContain('hidden md:flex');

    const backBtn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'back-to-list');
    expect(backBtn).toBeTruthy();
    await act(async () => { backBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    expect(listPane?.className).not.toContain('hidden md:block');
    expect(chatPane?.className).toContain('hidden md:flex');
  });

  it('opens direct conversation URLs on the thread pane with a back path to the list', async () => {
    const conv = {
      id: 'c1',
      participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }],
      unreadCount: 0,
      isMuted: false,
      isArchived: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    Object.assign(hookState, {
      conversations: [conv],
      messages: [],
      currentConversation: conv,
      isLoading: false,
      isLoadingConversations: false,
      conversationsError: null,
      messagesError: null,
      hasMore: false,
      typingUsers: new Set(),
      loadMore: vi.fn(),
      sendMessage: vi.fn(),
      editMessage: vi.fn(),
      deleteMessage: vi.fn(),
      addReaction: vi.fn(),
      sendTyping: vi.fn(),
      searchMessages: vi.fn(),
      refreshConversations: vi.fn(),
      retryMessages: vi.fn(),
    });

    const c = render(createElement(MessagesPage, { initialConversationId: 'c1' }));
    const listPane = c.querySelector('[data-testid="conversation-list-pane"]');
    const chatPane = c.querySelector('[data-testid="chat-thread-pane"]');

    expect(listPane?.className).toContain('hidden md:block');
    expect(chatPane?.className).not.toContain('hidden md:flex');

    const backBtn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'back-to-list');
    await act(async () => { backBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    expect(listPane?.className).not.toContain('hidden md:block');
    expect(chatPane?.className).toContain('hidden md:flex');
  });
});

describe('MessagesPage archive action', () => {
  const conv = { id: 'c1', participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }], unreadCount: 0, isMuted: false, isArchived: false, createdAt: new Date(), updatedAt: new Date() };
  const setup = () => {
    const refreshConversations = vi.fn();
    Object.assign(hookState, {
      conversations: [conv], messages: [], currentConversation: conv, isLoading: false, isLoadingConversations: false,
      conversationsError: null, messagesError: null, hasMore: false, typingUsers: new Set(),
      loadMore: vi.fn(), sendMessage: vi.fn(), editMessage: vi.fn(), deleteMessage: vi.fn(), addReaction: vi.fn(), sendTyping: vi.fn(),
      searchMessages: vi.fn(), refreshConversations, retryMessages: vi.fn(),
    });
    return refreshConversations;
  };
  const clickArchive = async (c: HTMLElement) => {
    const btn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'archive-c1');
    await act(async () => { btn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  };

  it('archives the clicked conversation, closes the open thread and refreshes the list', async () => {
    archiveMock.mockResolvedValue(undefined);
    const refresh = setup();
    const c = render(createElement(MessagesPage, { initialConversationId: 'c1' }));
    await clickArchive(c);
    expect(archiveMock).toHaveBeenCalledWith('c1');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(c.querySelector('[role="alert"]')).toBeNull();
    expect(c.querySelector('[data-testid="chat"]')).toBeNull();
  });

  it('on failure shows an error and leaves the list and open thread unchanged', async () => {
    archiveMock.mockRejectedValue(new Error('Request failed with status 500'));
    const refresh = setup();
    const c = render(createElement(MessagesPage, { initialConversationId: 'c1' }));
    await clickArchive(c);
    expect(archiveMock).toHaveBeenCalledWith('c1');
    expect(refresh).not.toHaveBeenCalled();
    expect(c.querySelector('[role="alert"]')?.textContent).toContain('Could not archive');
    expect(c.querySelector('[data-testid="chat"]')).not.toBeNull();
  });
});