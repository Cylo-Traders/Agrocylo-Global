import { fireEvent, screen, waitFor } from '@testing-library/dom';
import { act, createElement } from 'react';
import { createRoot, type Root } from '../../node_modules/react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../types/messaging';
import ChatWindow from './ChatWindow';

const message: Message = {
  id: 'match-1',
  conversationId: 'conversation-1',
  senderId: 'GOTHER',
  content: 'The searched message',
  type: 'text',
  reactions: [],
  isEdited: false,
  createdAt: new Date('2026-01-02T03:04:00.000Z'),
  readBy: [],
};

const roots: Root[] = [];

function renderChat(
  onSearch: (query: string) => Promise<Message[]>,
  messages: Message[] = [],
  onReport?: (messageId: string, reason: string) => Promise<void> | void,
  onBack?: () => void,
) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(createElement(ChatWindow, {
    messages,
    currentUserId: 'gme',
    isLoading: false,
    hasMore: false,
    typingUsers: new Set<string>(),
    onLoadMore: vi.fn(),
    onSend: vi.fn(async () => undefined),
    onEdit: vi.fn(async () => undefined),
    onDelete: vi.fn(),
    onReact: vi.fn(),
    onTyping: vi.fn(),
    onBack,
    onReport,
    onSearch,
  })));
  return container;
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('ChatWindow message search', () => {
  it('renders matching results and opens, scrolls to, and highlights a selected match', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    renderChat(vi.fn().mockResolvedValue([message]));
    const search = screen.getByPlaceholderText('Search messages...');
    await act(async () => {
      fireEvent.change(search, { target: { value: 'searched' } });
      fireEvent.keyDown(search, { key: 'Enter' });
    });

    const result = await screen.findByRole('button', { name: /The searched message/ });
    await act(async () => { fireEvent.click(result); });

    const selected = document.querySelector('[data-message-id="match-1"]');
    expect(selected).not.toBeNull();
    expect(selected?.classList.contains('ring-yellow-400')).toBe(true);
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
  });

  it('shows an explicit no-results state after a submitted search', async () => {
    renderChat(vi.fn().mockResolvedValue([]));
    const search = screen.getByPlaceholderText('Search messages...');
    await act(async () => {
      fireEvent.change(search, { target: { value: 'missing' } });
      fireEvent.keyDown(search, { key: 'Enter' });
    });
    expect(await screen.findByText('No messages found')).not.toBeNull();
  });

  it('identifies own messages case-insensitively and only offers own-message actions', () => {
    const ownMessage = { ...message, id: 'own', senderId: 'GME' };
    const otherMessage = { ...message, id: 'other', senderId: 'GOTHER' };
    renderChat(vi.fn(), [ownMessage, otherMessage]);

    expect(document.querySelector('[data-message-id="own"]')?.classList.contains('justify-end')).toBe(true);
    expect(document.querySelector('[data-message-id="other"]')?.classList.contains('justify-start')).toBe(true);
    expect(screen.getAllByText('✏️')).toHaveLength(1);
    expect(screen.getAllByText('🗑️')).toHaveLength(1);
  });

  it('surfaces search request errors', async () => {
    renderChat(vi.fn().mockRejectedValue(new Error('Search unavailable')));
    const search = screen.getByPlaceholderText('Search messages...');
    await act(async () => {
      fireEvent.change(search, { target: { value: 'failed' } });
      fireEvent.keyDown(search, { key: 'Enter' });
    });
    expect(await screen.findByText('Search failed: Search unavailable')).not.toBeNull();
  });
});

describe('ChatWindow message reporting', () => {
  it('prompts for a reason, submits report, and shows success feedback', async () => {
    const onReport = vi.fn().mockResolvedValue(undefined);
    renderChat(vi.fn(), [message], onReport);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Report message' }));
    });

    const reasonInput = screen.getByLabelText('Reason');
    await act(async () => {
      fireEvent.change(reasonInput, { target: { value: '  Spam link  ' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit Report' }));
    });

    expect(onReport).toHaveBeenCalledTimes(1);
    expect(onReport).toHaveBeenCalledWith('match-1', 'Spam link');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Message reported');
  });

  it('prevents duplicate submissions while a report is in flight', async () => {
    let resolveReport!: () => void;
    const onReport = vi.fn(
      () => new Promise<void>((resolve) => { resolveReport = resolve; }),
    );
    renderChat(vi.fn(), [message], onReport);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Report message' }));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Scam' } });
    });

    const submitButton = screen.getByRole('button', { name: 'Submit Report' });
    await act(async () => {
      fireEvent.click(submitButton);
    });

    const submittingButton = screen.getByRole('button', { name: 'Submitting...' }) as HTMLButtonElement;
    expect(submittingButton.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(submittingButton);
    });
    expect(onReport).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveReport();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the report dialog open with error feedback when submission fails', async () => {
    const onReport = vi.fn().mockRejectedValue(new Error('Network error'));
    renderChat(vi.fn(), [message], onReport);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Report message' }));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Harassment' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit Report' }));
    });

    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Network error');
    expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Harassment');
  });

  it('renders a mobile back control when onBack is provided and invokes it', async () => {
    const onBack = vi.fn();
    renderChat(vi.fn(), [message], undefined, onBack);

    const backButton = screen.getByRole('button', { name: 'Back to conversations' });
    expect(backButton.className).toContain('md:hidden');

    await act(async () => {
      fireEvent.click(backButton);
    });
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
