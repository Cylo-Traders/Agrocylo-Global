import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ChatWindow from './ChatWindow';

const roots: Root[] = [];
afterEach(() => { for (const r of roots.splice(0)) act(() => r.unmount()); document.body.innerHTML = ''; });

function render(ui: React.ReactElement) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(ui));
  return container;
}

const base = {
  messages: [], currentUserId: 'gme', isLoading: false, hasMore: false,
  typingUsers: new Set<string>(), onLoadMore: vi.fn(), onSend: vi.fn(async () => undefined),
  onEdit: vi.fn(async () => undefined), onDelete: vi.fn(async () => undefined), onReact: vi.fn(), onTyping: vi.fn(),
};

describe('ChatWindow error/empty states', () => {
  it('shows thread error with retry', () => {
    const onRetry = vi.fn();
    const c = render(createElement(ChatWindow, { ...base, error: 'Failed to load messages', onRetry }));
    expect(c.textContent).toContain('Failed to load messages');
    const btn = Array.from(c.querySelectorAll('button')).find(b => b.textContent === 'Retry');
    act(() => { btn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows true empty thread state only without error', () => {
    const c = render(createElement(ChatWindow, { ...base }));
    expect(c.textContent).toContain('No messages yet');
    expect(c.textContent).not.toContain('Retry');
  });

  it('does not render attachment picker', () => {
    const c = render(createElement(ChatWindow, { ...base }));
    expect(c.querySelector('input[type="file"]')).toBeNull();
    expect(c.textContent).toContain('Attachments are not available yet');
  });
});
