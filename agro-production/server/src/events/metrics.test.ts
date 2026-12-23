import { describe, it, expect } from 'vitest';
import { getEventMetrics, recordReorgRollback } from './metrics.js';

describe('event metrics', () => {
  it('records successful reorg rollbacks as counters', () => {
    const before = getEventMetrics();
    recordReorgRollback(3);
    const after = getEventMetrics();

    expect(after.reorg_rollbacks).toBe(before.reorg_rollbacks + 1);
    expect(after.reorg_reverted_transactions).toBe(
      before.reorg_reverted_transactions + 3,
    );
    expect(after.by_action).toEqual(before.by_action);
  });
});
