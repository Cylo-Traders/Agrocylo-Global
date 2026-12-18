# Checkout and session safety

The checkout flow must fail closed when a confirmed cart snapshot or stock
revalidation is unavailable. A missing snapshot is not equivalent to an
unchanged cart, and a rejected product lookup must never be treated as a clean
availability result before signing.

Wallet-scoped notifications must be reset when the active wallet changes or is
disconnected. Responses from an earlier wallet session must not update the
current list, unread badge, or error state.
