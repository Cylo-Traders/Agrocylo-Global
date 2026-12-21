/**
 * Focused client helpers for issues #1591, #1592, #1593, #1601.
 * Pure functions so they can be tested without a running backend or wallet.
 */

/** #1591: writes must carry the authenticated session and wallet identity. */
export function authorizedWriteHeaders(
  walletAddress: string | null,
  token: string | null,
): Record<string, string> {
  if (!walletAddress || !token) {
    throw new Error("Connect and sign in before performing this action");
  }
  return {
    Authorization: `Bearer ${token}`,
    "X-Wallet-Address": walletAddress,
    "Content-Type": "application/json",
  };
}

/** #1592: cursor paging that appends without duplicating page one. */
export function appendPage<T extends { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
): { items: T[]; added: number } {
  const seen = new Set(current.map((item) => item.id));
  const fresh = incoming.filter((item) => !seen.has(item.id));
  return { items: [...current, ...fresh], added: fresh.length };
}

/** #1593: a reminder is actionable only once per plan. */
export function reminderStatus(state: "idle" | "pending" | "sent" | "error"): {
  canRequest: boolean;
  label: string;
} {
  switch (state) {
    case "idle":
    case "error":
      return { canRequest: true, label: "Send reminder" };
    case "pending":
      return { canRequest: false, label: "Sending..." };
    case "sent":
      return { canRequest: false, label: "Reminder sent" };
  }
}

/** #1601: keeps inbox previews in sync with thread events. */
export interface ConversationSummary {
  id: string;
  lastMessage: string;
  updatedAt: number;
}

export function syncConversation(
  summaries: readonly ConversationSummary[],
  event: ConversationSummary,
): ConversationSummary[] {
  const index = summaries.findIndex((item) => item.id === event.id);
  if (index === -1) return [event, ...summaries];
  const next = [...summaries];
  next[index] = event;
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}
