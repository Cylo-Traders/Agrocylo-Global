import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConversationList from './ConversationList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const conv = {
  id: 'c1',
  participants: [{ id: 'gme', name: 'Me' }, { id: 'other', name: 'Other' }],
  unreadCount: 0,
  isMuted: false,
  isArchived: false,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const base = { conversations: [conv], currentUserId: 'gme', onSelect: vi.fn() };

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;

function render(props: Parameters<typeof createElement<typeof base>>[1]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root!.render(createElement(ConversationList as never, props as never)); });
  return host;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.clearAllMocks();
});

describe('ConversationList archive action', () => {
  it('renders an archive control that calls onArchive with the id and does not select the row', () => {
    const onArchive = vi.fn();
    const c = render({ ...base, onArchive });
    const btn = c.querySelector('button[aria-label^="Archive conversation"]') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    act(() => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onArchive).toHaveBeenCalledWith('c1');
    expect(base.onSelect).not.toHaveBeenCalled();
  });

  it('renders no archive control when onArchive is not provided', () => {
    const c = render({ ...base });
    expect(c.querySelector('button[aria-label^="Archive conversation"]')).toBeNull();
  });

  it('exposes no mute control', () => {
    const c = render({ ...base, onArchive: vi.fn() });
    expect(c.textContent?.toLowerCase()).not.toContain('mute');
  });
});