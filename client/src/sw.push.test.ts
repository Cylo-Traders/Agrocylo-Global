import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadSw() {
  const code = fs.readFileSync(path.resolve(process.cwd(),'public/sw.js'), 'utf8');
  const listeners: Record<string, (event: any) => void> = {};
  const registration = { showNotification: vi.fn(async () => undefined) };
  const ctx: any = {
    self: {
      location: { origin: 'https://example.com' },
      registration,
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn(), openWindow: vi.fn(async () => undefined) },
      addEventListener: (type: string, cb: (event: any) => void) => {
        listeners[type] = cb;
      },
    },
    caches: {
      open: vi.fn(async () => ({ addAll: vi.fn(), add: vi.fn(), match: vi.fn(), put: vi.fn() })),
      keys: vi.fn(async () => []),
      match: vi.fn(async () => undefined),
    },
    Response,
    URL,
    console,
    Promise,
  };
  vm.runInNewContext(code, ctx, { filename: 'sw.js' });
  return { listeners, registration };
}

function pushEvent(data: unknown) {
  return {
    data: data === undefined ? null : { json: () => { if (data instanceof Error) throw data; return data; } },
    waitUntil: (p: Promise<unknown>) => p,
  };
}

describe('service worker push', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders valid payload', async () => {
    const { listeners, registration } = loadSw();
    await listeners.push(pushEvent({ title: 'Hi', body: 'Body', icon: '/i.png', url: '/orders/1' }));
    expect(registration.showNotification).toHaveBeenCalledWith('Hi', expect.objectContaining({
      body: 'Body',
      icon: '/i.png',
      data: '/orders/1',
    }));
  });

  it('falls back for empty payload', async () => {
    const { listeners, registration } = loadSw();
    await listeners.push(pushEvent(undefined));
    expect(registration.showNotification).toHaveBeenCalledWith('Cylo Global', expect.objectContaining({
      body: 'You have a new notification.',
      data: '/',
    }));
  });

  it('falls back for malformed payload', async () => {
    const { listeners, registration } = loadSw();
    const bad = pushEvent(new Error('bad json'));
    expect(() => listeners.push(bad)).not.toThrow();
    await Promise.resolve();
    expect(registration.showNotification).toHaveBeenCalledWith('Cylo Global', expect.objectContaining({
      body: 'You have a new notification.',
      data: '/',
    }));
  });
});
