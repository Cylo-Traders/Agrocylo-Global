"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ExternalLink,
  Loader2,
  ShoppingBag,
  X,
} from "lucide-react";

import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { useCart } from "@/context/CartContext";
import type { CartGroup } from "@/types/cart";
import { useWallet } from "@/hooks/useWallet";
import {
  buildCreateOrderTransaction,
  approveToken,
} from "@/services/stellar/contractService";
import { resolveIndexedOrderId } from "@/services/orderService";
import {
  revalidateCartStock,
  type StockRevalidationIssue,
} from "@/services/productService";
import {
  getNetworkConfig,
  isContractConfigured,
  requireTokenContractId,
} from "@/services/stellar/networkConfig";
import { formatTruncatedAddress } from "@/lib/helpers/format-address";
import { deliveryDeadlineSchema, toDatetimeLocalMin } from "@/lib/validation";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  feeFromGrossStroops,
  formatMinorUnits,
} from "@/lib/feeCalculations";

// ─────────────────────────────────────────────────────────────────────────────

type OrderSuccess = { orderId: string | null; farmerWallet: string; currency: string; groupKey: string; txHash: string };
type OrderFailure = { farmerWallet: string; currency: string; groupKey: string; error: string };
type GroupStatus = "pending" | "success" | "error";
type CleanupFailure = { farmerWallet: string; error: string; itemIds: string[] };

function groupKeyOf(g: CartGroup): string {
  return `${g.farmer_wallet}|${g.currency}`;
}
function groupKeyFromParts(farmerWallet: string, currency: string): string {
  return `${farmerWallet}|${currency}`;
}

// ─────────────────────────────────────────────────────────────────────────────

export default function CartDrawer() {
  const router = useRouter();
  const {
    cart,
    cartLoading,
    cartError,
    drawerOpen,
    setDrawerOpen,
    itemCount,
    refreshCart,
    setQuantityForProduct,
    removeCartItem,
    hasPendingUpdates,
    getConfirmedCart,
  } = useCart();
  const { address, connected, signAndSubmit } = useWallet();

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [deliveryDeadline, setDeliveryDeadline] = useState<string>("");
  const [deadlineError, setDeadlineError] = useState<string | undefined>(
    undefined,
  );
  const [running, setRunning] = useState(false);
  const [successOrders, setSuccessOrders] = useState<OrderSuccess[]>([]);
  const [failedOrders, setFailedOrders] = useState<OrderFailure[]>([]);
  const [cleanupFailures, setCleanupFailures] = useState<CleanupFailure[]>([]);
  const [progressMessage, setProgressMessage] = useState<string>("");
  const [stockIssues, setStockIssues] = useState<StockRevalidationIssue[]>([]);
  const [groupProgress, setGroupProgress] = useState<
    Record<string, GroupStatus>
  >({});

  // Operation snapshot – keeps the active checkout isolated from drawer visibility
  const operationIdRef = useRef(0);
  const checkoutGroupsRef = useRef<CartGroup[] | null>(null);

  const totals = useMemo(() => {
    const gross = cart.groups.reduce(
      (acc, g) => acc + (BigInt(g.subtotal) || BigInt(0)),
      BigInt(0),
    );
    const fee = feeFromGrossStroops(gross);
    const net = gross - fee;
    return { gross, fee, net };
  }, [cart.groups]);

  // Per-currency subtotal/fee/net breakdown for the review and confirm steps.
  const totalsPerCurrency = useMemo(() => {
    const byCurrency = new Map<string, bigint>();
    for (const g of cart.groups) {
      const prev = byCurrency.get(g.currency) ?? BigInt(0);
      byCurrency.set(g.currency, prev + (BigInt(g.subtotal) || BigInt(0)));
    }
    return Array.from(byCurrency.entries()).map(([currency, gross]) => {
      const fee = feeFromGrossStroops(gross);
      return { currency, gross, fee, net: gross - fee };
    });
  }, [cart.groups]);

  const closeAndReset = useCallback(() => {
    if (running) return;
    setStep(1);
    setDeliveryDeadline("");
    setSuccessOrders([]);
    setFailedOrders([]);
    setCleanupFailures([]);
    setProgressMessage("");
    setStockIssues([]);
    setGroupProgress({});
    checkoutGroupsRef.current = null;
    setDrawerOpen(false);
  }, [running, setDrawerOpen]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        if (running) {
          // Block dismissal while escrow creation is pending – prevents clearing
          // running/results while createOrdersForCart still awaits signatures.
          toast.message("Checkout in progress — please wait for escrow creation to complete.");
          return;
        }
        closeAndReset();
        return;
      }
      setDrawerOpen(true);
    },
    [running, closeAndReset, setDrawerOpen],
  );

  const retryResolveOrder = useCallback(async (txHash: string) => {
    try {
      const orderId = await resolveIndexedOrderId(txHash);
      if (orderId) {
        setSuccessOrders((prev) =>
          prev.map((order) =>
            order.txHash === txHash ? { ...order, orderId } : order,
          ),
        );
      } else {
        toast.message("Order is not indexed on chain yet. Please check again shortly.");
      }
    } catch {
      toast.error("Could not check order status. Please try again.");
    }
  }, []);

  const retryCleanup = useCallback(async () => {
    if (cleanupFailures.length === 0) return;
    const pending = [...cleanupFailures];
    const remainingFailures: CleanupFailure[] = [];
    for (const entry of pending) {
      try {
        await Promise.all(entry.itemIds.map((id) => removeCartItem(id)));
      } catch (err) {
        remainingFailures.push({
          farmerWallet: entry.farmerWallet,
          error: err instanceof Error ? err.message : "Failed to clear cart items.",
          itemIds: entry.itemIds,
        });
      }
    }
    setCleanupFailures(remainingFailures);
    await refreshCart();
    if (remainingFailures.length === 0) {
      toast.success("Cart cleanup completed.");
    }
  }, [cleanupFailures, removeCartItem, refreshCart]);

  async function createOrdersForCart(groups: CartGroup[]) {
    if (running) return;
    if (!isContractConfigured()) {
      toast.error("Platform not yet configured for this network. Checkout is unavailable.");
      return;
    }
    if (!address || !connected) {
      toast.error("Connect your wallet to checkout.");
      return;
    }
    if (hasPendingUpdates) {
      toast.error("Cart updates are still pending. Please wait a moment and try again.");
      return;
    }
    const deadlineResult = deliveryDeadlineSchema.safeParse(
      deliveryDeadline?.trim() ?? "",
    );
    if (!deadlineResult.success) {
      const msg =
        deadlineResult.error.issues[0]?.message ??
        "Please select a valid future delivery deadline.";
      setDeadlineError(msg);
      toast.error(msg);
      return;
    }
    setDeadlineError(undefined);
    const deadline = deadlineResult.data;

    const opId = ++operationIdRef.current;
    checkoutGroupsRef.current = groups;
    setRunning(true);
    setSuccessOrders([]);
    setFailedOrders([]);
    setCleanupFailures([]);
    setStockIssues([]);
    setProgressMessage("Starting checkout…");

    // Obtain confirmed snapshot before signing to avoid stale subtotal
    let snapshotGroups: CartGroup[] = groups;
    try {
      setProgressMessage("Confirming cart…");
      const confirmed = await getConfirmedCart();
      if (confirmed) {
        snapshotGroups = confirmed.groups;
        if (snapshotGroups.length === 0 && groups.length > 0) {
          toast.error("Cart confirmation failed. Please try again.");
          setRunning(false);
          setProgressMessage("Checkout failed: could not confirm cart.");
          return;
        }
      } else {
        toast.error("Cart confirmation failed. Please retry.");
        setRunning(false);
        setProgressMessage("Checkout blocked: a confirmed cart snapshot is required.");
        return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to confirm cart.";
      toast.error(msg);
      setRunning(false);
      setProgressMessage(msg);
      return;
    }

    checkoutGroupsRef.current = snapshotGroups;

    // Revalidate live stock/availability against the confirmed snapshot before
    // any signature is requested. The server remains the source of truth; if a
    // listing changed since it was added we surface the changes and stop here
    // rather than signing an order that can no longer be fulfilled (#1401).
    setProgressMessage("Rechecking stock and availability…");
    let issues: StockRevalidationIssue[] = [];
    try {
      issues = await revalidateCartStock(
        snapshotGroups.flatMap((g) => g.items),
      );
    } catch {
      toast.error("Availability could not be verified. Please retry.");
      setRunning(false);
      setProgressMessage("Checkout blocked: availability could not be verified.");
      return;
    }
    if (operationIdRef.current !== opId) return;
    if (issues.length > 0) {
      setStockIssues(issues);
      setRunning(false);
      setProgressMessage(
        "Stock or availability changed. Review the updates before signing.",
      );
      toast.error(
        "Some items changed since you added them. Review the updates before signing.",
      );
      return;
    }
    setStockIssues([]);

    // Derive progress and totals from the confirmed snapshot
    setGroupProgress(
      Object.fromEntries(snapshotGroups.map((g) => [groupKeyOf(g), "pending"])),
    );

    let succeededCount = 0;
    const failedGroups: OrderFailure[] = [];

    const recordGroupFailure = (
      farmerWallet: string,
      currency: string,
      groupKey: string,
      error: string,
    ) => {
      failedGroups.push({ farmerWallet, currency, groupKey, error });
      setFailedOrders((prev) => [
        ...prev,
        { farmerWallet, currency, groupKey, error },
      ]);
      setGroupProgress((prev) => ({ ...prev, [groupKey]: "error" }));
    };

    try {
      // Sequential — Freighter only handles one signing prompt at a time.
      for (let i = 0; i < snapshotGroups.length; i++) {
        // Guard: if a newer operation started, abort this one
        if (operationIdRef.current !== opId) break;
        const group = snapshotGroups[i];
        const farmerWallet = group.farmer_wallet;
        const currency = group.currency;
        const gKey = groupKeyOf(group);
        const idxLabel = `${i + 1} of ${snapshotGroups.length}`;

        try {
          const gross = BigInt(group.subtotal || "0");

          setProgressMessage(`Creating order ${idxLabel}…`);

          let tokenContractId: string;
          try {
            tokenContractId = requireTokenContractId(currency);
          } catch {
            recordGroupFailure(
              farmerWallet,
              currency,
              gKey,
              `Missing token contract for ${currency}.`,
            );
            continue;
          }

          if (gross <= BigInt(0)) {
            recordGroupFailure(
              farmerWallet,
              currency,
              gKey,
              "Amount must be positive.",
            );
            continue;
          }

          const { contractId } = getNetworkConfig();

          // Step A: token approval (best-effort — skip on simulation failure).
          if (contractId && contractId.trim().length > 0) {
            const approval = await approveToken(
              address,
              tokenContractId,
              contractId,
              gross,
            );
            if (approval.success && approval.data) {
              setProgressMessage(`Approving escrow (${idxLabel})…`);
              const approvalResult = await signAndSubmit(approval.data);
              if (!approvalResult.success || !approvalResult.txHash) {
                recordGroupFailure(
                  farmerWallet,
                  currency,
                  gKey,
                  approvalResult.error || "Approval transaction failed.",
                );
                continue;
              }
            }
          }

          // Step B: create_order
          const built = await buildCreateOrderTransaction(
            address,
            farmerWallet,
            tokenContractId,
            gross,
            deadline,
          );

          if (!built.success || !built.data) {
            recordGroupFailure(
              farmerWallet,
              currency,
              gKey,
              built.error || "Failed to build create_order transaction.",
            );
            continue;
          }

          setProgressMessage(`Creating escrow (${idxLabel})…`);
          const createResult = await signAndSubmit(built.data);
          if (!createResult.success || !createResult.txHash) {
            recordGroupFailure(
              farmerWallet,
              currency,
              gKey,
              createResult.error || "create_order transaction failed.",
            );
            continue;
          }

          succeededCount += 1;
          setSuccessOrders((prev) => [
            ...prev,
            {
              orderId: null,
              farmerWallet,
              currency,
              groupKey: gKey,
              txHash: createResult.txHash!,
            },
          ]);
          setGroupProgress((prev) => ({ ...prev, [gKey]: "success" }));

          // Remove items for this farmer+currency so a partial-failure retry doesn't
          // duplicate the orders that already succeeded.
          // Cleanup failures are isolated – they must not mark the escrow as failed
          // and must not trigger another escrow creation on retry.
          try {
            await Promise.all(group.items.map((it) => removeCartItem(it.id)));
            await refreshCart();
          } catch (err) {
            const cleanupError = err instanceof Error ? err.message : "Failed to clear cart items after escrow creation.";
            setCleanupFailures((prev) => [
              ...prev,
              { farmerWallet, error: cleanupError, itemIds: group.items.map((it) => it.id) },
            ]);
            // Still refresh to sync any partial removals; ignore secondary errors
            try {
              await refreshCart();
            } catch {
              // ignore
            }
          }

          try {
            const resolvedOrderId = await resolveIndexedOrderId(
              createResult.txHash!,
            );
            if (resolvedOrderId) {
              setSuccessOrders((prev) =>
                prev.map((order) =>
                  order.txHash === createResult.txHash
                    ? { ...order, orderId: resolvedOrderId }
                    : order,
                ),
              );
            }
          } catch {
          }
        } catch (err) {
          const error =
            err instanceof Error ? err.message : "Failed to create order.";
          recordGroupFailure(farmerWallet, currency, gKey, error);
        }
      }
    } finally {
      // Only the owning operation may clear running/step; prevents a stale
      // closeAndReset from masking an in-flight checkout.
      if (operationIdRef.current === opId) {
        setRunning(false);
        setStep(3);
        if (failedGroups.length === 0) {
          setProgressMessage("Checkout complete.");
        } else {
          const failedLabels = failedGroups
            .map((f) => formatTruncatedAddress(f.farmerWallet))
            .join(", ");
          setProgressMessage(
            `Checkout finished with ${failedGroups.length} failed group${failedGroups.length === 1 ? "" : "s"} (${succeededCount} succeeded): ${failedLabels}`,
          );
        }
      }
    }
  }

  const groups = cart.groups;
  const empty = groups.length === 0;
  const hasResult = successOrders.length > 0 || failedOrders.length > 0 || cleanupFailures.length > 0;

  return (
    <Sheet
      open={drawerOpen}
      onOpenChange={handleOpenChange}
    >
      <SheetContent
        side="right"
        className="flex w-full max-w-lg flex-col gap-0 p-0 sm:max-w-lg"
      >
        <SheetHeader className="border-b px-6 py-4">
          <div className="flex items-center justify-between gap-3">
            <SheetTitle className="flex items-center gap-2 text-lg">
              <ShoppingBag className="size-4" />
              Cart
              {itemCount > 0 && (
                <Badge variant="secondary" className="ml-1">
                  {itemCount}
                </Badge>
              )}
            </SheetTitle>
            <StepIndicator step={step} />
          </div>
          <SheetDescription className="sr-only">
            Review items, set a delivery deadline, and create escrow orders per
            farmer.
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 overflow-auto p-6">
          {cartLoading ? (
            <p className="text-muted-foreground text-sm">Loading cart…</p>
          ) : cartError ? (
            <p className="text-destructive text-sm">{cartError}</p>
          ) : step === 3 || hasResult ? (
            <Step3Result
              successOrders={successOrders}
              failedOrders={failedOrders}
              cleanupFailures={cleanupFailures}
              onView={(orderId) => {
                closeAndReset();
                router.push(`/orders/${orderId}`);
              }}
              onRetryCleanup={() => void retryCleanup()}
              onRetryResolve={(txHash) => void retryResolveOrder(txHash)}
            />
          ) : empty ? (
            <EmptyCart
              onBrowse={() => {
                closeAndReset();
                router.push("/market");
              }}
            />
          ) : step === 1 ? (
            <Step1Review
              groups={groups}
              totalsPerCurrency={totalsPerCurrency}
              setQuantityForProduct={setQuantityForProduct}
              hasPendingUpdates={hasPendingUpdates}
            />
          ) : step === 2 ? (
            <Step2Confirm
              groups={groups}
              totalsPerCurrency={totalsPerCurrency}
              deliveryDeadline={deliveryDeadline}
              setDeliveryDeadline={setDeliveryDeadline}
              running={running}
              progressMessage={progressMessage}
              groupProgress={groupProgress}
              hasPendingUpdates={hasPendingUpdates}
              stockIssues={stockIssues}
            />
          ) : (
            <Step3Result
              successOrders={successOrders}
              failedOrders={failedOrders}
              cleanupFailures={cleanupFailures}
              onView={(orderId) => {
                closeAndReset();
                router.push(`/orders/${orderId}`);
              }}
              onRetryCleanup={() => void retryCleanup()}
              onRetryResolve={(txHash) => void retryResolveOrder(txHash)}
            />
          )}
        </div>

        {(!empty || step === 3 || hasResult) && (
          <SheetFooter className="border-t px-6 py-4">
            {step === 1 && (
              <div className="flex w-full gap-3">
                <Button
                  variant="outline"
                  onClick={() => setDrawerOpen(false)}
                  className="flex-1"
                  disabled={running}
                >
                  Continue shopping
                </Button>
                <Button onClick={() => setStep(2)} className="flex-[2]" disabled={hasPendingUpdates || cartLoading}>
                  Proceed to Checkout
                  <ArrowRight className="size-4" />
                </Button>
              </div>
            )}
            {step === 2 && (
              <div className="flex w-full gap-3">
                <Button
                  variant="outline"
                  onClick={() => setStep(1)}
                  disabled={running}
                  className="flex-1"
                >
                  <ArrowLeft className="size-4" />
                  Back
                </Button>
                <Button
                  onClick={() => void createOrdersForCart(groups)}
                  isLoading={running}
                  disabled={running || !deliveryDeadline || hasPendingUpdates}
                  className="flex-[2]"
                >
                  {running ? "Signing…" : hasPendingUpdates ? "Saving cart…" : "Confirm & Create Escrow Orders"}
                </Button>
              </div>
            )}
            {step === 3 && (
              <div className="flex w-full gap-3">
                <Button
                  variant="outline"
                  onClick={() => setStep(1)}
                  className="flex-1"
                  disabled={running}
                >
                  Back to cart
                </Button>
                <Button onClick={closeAndReset} className="flex-[2]" disabled={running}>
                  Done
                </Button>
              </div>
            )}
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-components

function StepIndicator({ step }: { step: 1 | 2 | 3 }) {
  const labels = ["Review", "Confirm", "Done"] as const;
  return (
    <div className="hidden items-center gap-1.5 sm:flex">
      {labels.map((label, i) => {
        const idx = (i + 1) as 1 | 2 | 3;
        const isActive = idx === step;
        const isDone = idx < step;
        return (
          <div key={label} className="flex items-center gap-1.5">
            <span
              className={cn(
                "grid size-6 place-content-center rounded-full text-[10px] font-semibold",
                isDone && "bg-primary text-primary-foreground",
                isActive && "bg-primary/10 text-primary ring-2 ring-primary",
                !isActive && !isDone && "bg-muted text-muted-foreground",
              )}
            >
              {isDone ? <Check className="size-3" /> : idx}
            </span>
            {i < labels.length - 1 && (
              <span
                className={cn(
                  "h-px w-3",
                  isDone ? "bg-primary" : "bg-border",
                )}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function EmptyCart({ onBrowse }: { onBrowse: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <div className="bg-muted text-muted-foreground grid size-16 place-content-center rounded-full">
        <ShoppingBag className="size-7" />
      </div>
      <h3 className="text-lg font-semibold">Your cart is empty</h3>
      <p className="text-muted-foreground text-sm">
        Browse the market and add products to start a checkout.
      </p>
      <Button onClick={onBrowse} className="mt-2">
        Browse Market
      </Button>
    </div>
  );
}

function Step1Review({
  groups,
  totalsPerCurrency,
  setQuantityForProduct,
  hasPendingUpdates,
}: {
  groups: CartGroup[];
  totalsPerCurrency: Array<{ currency: string; gross: bigint; fee: bigint; net: bigint }>;
  setQuantityForProduct: (productId: string, quantity: number) => void;
  hasPendingUpdates?: boolean;
}) {
  return (
    <div className="space-y-5">
      {hasPendingUpdates && (
        <p className="text-muted-foreground flex items-center gap-1 text-xs">
          <Loader2 className="size-3 animate-spin" /> Saving cart…
        </p>
      )}
      <div className="space-y-4">
        {groups.map((g) => (
          <Card key={groupKeyOf(g)}>
            <CardHeader>
              <CardTitle className="text-sm font-semibold">
                {g.farmer_name}
              </CardTitle>
              <p className="text-muted-foreground font-mono text-xs">
                {formatTruncatedAddress(g.farmer_wallet)} ·{" "}
                <span className="font-sans">{g.currency}</span>
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              {g.items.map((it) => (
                <div
                  key={it.id}
                  className="flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{it.name}</p>
                    <p className="text-muted-foreground text-xs">
                      {formatMinorUnits(it.unit_price)} {g.currency} / {it.unit}
                    </p>
                  </div>
                  <div className="bg-secondary flex items-center gap-1 rounded-full p-1">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-7 rounded-full"
                      onClick={() =>
                        setQuantityForProduct(
                          it.product_id,
                          Number(it.quantity) - 1,
                        )
                      }
                    >
                      −
                    </Button>
                    <span className="min-w-6 text-center text-sm font-medium">
                      {it.quantity}
                    </span>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-7 rounded-full"
                      onClick={() =>
                        setQuantityForProduct(
                          it.product_id,
                          Number(it.quantity) + 1,
                        )
                      }
                    >
                      +
                    </Button>
                  </div>
                </div>
              ))}
              <Separator />
              <SubtotalRow
                gross={BigInt(g.subtotal)}
                currency={g.currency}
              />
            </CardContent>
          </Card>
        ))}
      </div>

      <Card className="bg-secondary/40">
        <CardContent className="space-y-1.5 py-4 text-sm">
          {totalsPerCurrency.length === 0 ? (
            <Row label="Subtotal" value="0" />
          ) : (
            totalsPerCurrency.map((t) => (
              <div key={t.currency} className="space-y-1.5">
                <Row label={`Subtotal (${t.currency})`} value={`${formatMinorUnits(t.gross)} ${t.currency}`} />
                <Row
                  label={`Platform fee (3%) (${t.currency})`}
                  value={`${formatMinorUnits(t.fee)} ${t.currency}`}
                  muted
                />
                <Row label={`Farmer receives (${t.currency})`} value={`${formatMinorUnits(t.net)} ${t.currency}`} bold />
                {totalsPerCurrency.length > 1 && <Separator className="my-2" />}
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Step2Confirm({
  groups,
  totalsPerCurrency,
  deliveryDeadline,
  setDeliveryDeadline,
  running,
  progressMessage,
  groupProgress,
  hasPendingUpdates,
  stockIssues,
}: {
  groups: CartGroup[];
  totalsPerCurrency: Array<{ currency: string; gross: bigint; fee: bigint; net: bigint }>;
  deliveryDeadline: string;
  setDeliveryDeadline: (v: string) => void;
  running: boolean;
  progressMessage: string;
  groupProgress: Record<string, GroupStatus>;
  hasPendingUpdates?: boolean;
  stockIssues?: StockRevalidationIssue[];
}) {
  return (
    <div className="space-y-5">
      {stockIssues && stockIssues.length > 0 && (
        <Card
          className="border-amber-500/40"
          role="alert"
          aria-live="assertive"
          data-testid="stock-revalidation"
        >
          <CardHeader>
            <CardTitle className="text-amber-600 flex items-center gap-2 text-sm">
              <X className="size-4" />
              Availability changed
            </CardTitle>
            <p className="text-muted-foreground text-xs">
              These items changed since you added them. Update your cart before
              signing.
            </p>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <ul className="list-inside list-disc space-y-1">
              {stockIssues.map((issue) => (
                <li key={`${issue.productId}-${issue.reason}`}>
                  {issue.message}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Input
        type="datetime-local"
        label="Delivery deadline"
        hint="The farmer must deliver before this time, or you can refund the escrow."
        value={deliveryDeadline}
        onChange={(e) => setDeliveryDeadline(e.target.value)}
      />

      {hasPendingUpdates && (
        <p className="text-amber-600 text-xs">Cart is still saving. Checkout will wait for confirmation.</p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Per-farmer escrow</CardTitle>
          <p className="text-muted-foreground text-xs">
            Each farmer in your cart settles into a separate Soroban escrow.
          </p>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {groups.map((g) => {
            const gKey = groupKeyOf(g);
            const status = groupProgress[gKey] ?? "pending";
            return (
              <div
                key={gKey}
                className="flex items-center justify-between gap-3"
              >
                <span className="truncate">{g.farmer_name} · {g.currency}</span>
                <GroupStatusBadge status={status} running={running} />
              </div>
            );
          })}
          {progressMessage && (
            <p className="text-muted-foreground border-t pt-2 text-xs">
              {progressMessage}
            </p>
          )}
        </CardContent>
      </Card>

      <Card className="bg-secondary/40">
        <CardContent className="space-y-1.5 py-4 text-sm">
          {totalsPerCurrency.map((t) => (
            <Row key={t.currency} label={`Total locked in escrow (${t.currency})`} value={`${formatMinorUnits(t.net)} ${t.currency}`} bold />
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

function Step3Result({
  successOrders,
  failedOrders,
  cleanupFailures,
  onView,
  onRetryCleanup,
  onRetryResolve,
}: {
  successOrders: OrderSuccess[];
  failedOrders: OrderFailure[];
  cleanupFailures: CleanupFailure[];
  onView: (orderId: string) => void;
  onRetryCleanup: () => void;
  onRetryResolve: (txHash: string) => void;
}) {
  return (
    <div className="space-y-5">
      {successOrders.length > 0 && (
        <Card className="border-primary/30">
          <CardHeader>
            <CardTitle className="text-primary flex items-center gap-2 text-sm">
              <Check className="size-4" />
              {successOrders.length} order
              {successOrders.length === 1 ? "" : "s"} created
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {successOrders.map((o) => (
              <div
                key={`${o.groupKey}-${o.orderId ?? o.txHash}`}
                className="flex items-start justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {o.orderId ? `Order #${o.orderId}` : "Order pending confirmation"} · {o.currency}
                  </p>
                  {!o.orderId && (
                    <p className="text-amber-600 text-xs">
                      Transaction submitted. Waiting for the on-chain order id.
                    </p>
                  )}
                  <p className="text-muted-foreground font-mono text-xs break-all">
                    {o.txHash}
                  </p>
                  <p className="text-muted-foreground font-mono text-xs">{formatTruncatedAddress(o.farmerWallet)}</p>
                </div>
                {o.orderId ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => onView(o.orderId!)}
                  >
                    View
                    <ExternalLink className="size-3.5" />
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => onRetryResolve(o.txHash)}
                  >
                    Check again
                  </Button>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {failedOrders.length > 0 && (
        <Card className="border-destructive/30">
          <CardHeader>
            <CardTitle className="text-destructive flex items-center gap-2 text-sm">
              <X className="size-4" />
              {failedOrders.length} failed
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {failedOrders.map((f, idx) => (
              <div key={`${f.groupKey}-${idx}`} className="space-y-0.5">
                <p className="font-mono text-xs">
                  {formatTruncatedAddress(f.farmerWallet)} · {f.currency}
                </p>
                <p className="text-muted-foreground text-sm">{f.error}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {cleanupFailures.length > 0 && (
        <Card className="border-amber-500/30">
          <CardHeader>
            <CardTitle className="text-amber-600 flex items-center gap-2 text-sm">
              <Loader2 className="size-4" />
              Cart cleanup pending
            </CardTitle>
            <p className="text-muted-foreground text-xs">
              Escrow succeeded but some cart items could not be cleared. Retry will not create another escrow.
            </p>
          </CardHeader>
          <CardContent className="space-y-3">
            {cleanupFailures.map((c, idx) => (
              <div key={idx} className="space-y-0.5">
                <p className="font-mono text-xs">
                  {formatTruncatedAddress(c.farmerWallet)}
                </p>
                <p className="text-muted-foreground text-sm">{c.error}</p>
              </div>
            ))}
            <Button variant="outline" size="sm" onClick={onRetryCleanup} className="w-full">
              Retry cart cleanup
            </Button>
          </CardContent>
        </Card>
      )}

      {successOrders.length === 0 && failedOrders.length === 0 && cleanupFailures.length === 0 && (
        <p className="text-muted-foreground text-sm text-center py-8">No orders were created.</p>
      )}
    </div>
  );
}

function GroupStatusBadge({
  status,
  running,
}: {
  status: GroupStatus;
  running: boolean;
}) {
  if (status === "success") {
    return (
      <Badge variant="success" className="gap-1">
        <Check className="size-3" />
        Created
      </Badge>
    );
  }
  if (status === "error") {
    return (
      <Badge variant="destructive" className="gap-1">
        <X className="size-3" />
        Failed
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="gap-1">
      {running ? <Loader2 className="size-3 animate-spin" /> : null}
      Pending
    </Badge>
  );
}

function Row({
  label,
  value,
  muted,
  bold,
}: {
  label: string;
  value: string;
  muted?: boolean;
  bold?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex justify-between",
        muted && "text-muted-foreground",
        bold && "text-base font-semibold",
      )}
    >
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}

function SubtotalRow({
  gross,
  currency,
}: {
  gross: bigint;
  currency: string;
}) {
  const fee = feeFromGrossStroops(gross);
  const net = gross - fee;
  return (
    <div className="space-y-1 text-xs" data-testid="group-totals">
      <div className="flex justify-between">
        <span className="text-muted-foreground">Subtotal</span>
        <span>
          {formatMinorUnits(gross)} {currency}
        </span>
      </div>
      <div className="flex justify-between">
        <span className="text-muted-foreground">Fee (3%)</span>
        <span className="text-muted-foreground">
          {formatMinorUnits(fee)} {currency}
        </span>
      </div>
      <div className="flex justify-between font-medium">
        <span>Farmer receives</span>
        <span>
          {formatMinorUnits(net)} {currency}
        </span>
      </div>
    </div>
  );
}
