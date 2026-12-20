import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConversationList from './ConversationList';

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

const base = { conversations: [], currentUserId: 'gme', onSelect: vi.fn() };

describe('ConversationList states', () => {
  it('shows loading state', () => {
    const c = render(createElement(ConversationList, { ...base, isLoading: true }));
    expect(c.textContent).toContain('Loading conversations');
  });

  it('shows error with retry and retries', () => {
    const onRetry = vi.fn();
    const c = render(createElement(ConversationList, { ...base, error: 'Boom', onRetry }));
    expect(c.textContent).toContain('Boom');
    const btn = c.querySelector('button');
    expect(btn?.textContent).toContain('Retry');
    act(() => { btn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows true empty state only without error/loading', () => {
    const c = render(createElement(ConversationList, { ...base }));
    expect(c.textContent).toContain('No conversations yet');
    expect(c.textContent).not.toContain('Retry');
  });
});
