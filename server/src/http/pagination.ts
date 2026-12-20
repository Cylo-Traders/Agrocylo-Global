import { ApiError } from './errors.js';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
/** Response header carrying the cursor for the next page; omitted on the last page. */
export const NEXT_CURSOR_HEADER = 'X-Next-Cursor';

export interface PageParams {
  limit: number;
  cursor: string | undefined;
}

/**
 * Reads `limit` (integer 1..MAX_PAGE_SIZE, default DEFAULT_PAGE_SIZE) and an
 * opaque `cursor` (id of the last row of the previous page) from a query string.
 * Malformed values are rejected with 400 instead of being silently ignored.
 */
export function parsePageParams(query: Record<string, unknown>): PageParams {
  let limit = DEFAULT_PAGE_SIZE;
  if (query.limit !== undefined) {
    const raw = String(query.limit);
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_PAGE_SIZE) {
      throw new ApiError(
        400,
        'Invalid Limit',
        `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`
      );
    }
    limit = Number(raw);
  }

  let cursor: string | undefined;
  if (query.cursor !== undefined) {
    const raw = String(query.cursor).trim();
    if (!raw || raw.length > 128) {
      throw new ApiError(
        400,
        'Invalid Cursor',
        'cursor must be the id of a row from a previous page'
      );
    }
    cursor = raw;
  }

  return { limit, cursor };
}
