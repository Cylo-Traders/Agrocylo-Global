import type { ProvenanceRecord } from "@/types/provenance";
import { EMPTY_PROVENANCE_MILESTONES } from "@/types/provenance";
import { apiRequest, isApiRequestError } from "@/lib/apiHelper";

function publicBaseUrl(): string {
  if (typeof window !== "undefined") {
    return window.location.origin;
  }
  return process.env.NEXT_PUBLIC_APP_URL ?? "https://agrocylo.app";
}

export interface OrderProvenanceResult {
  record: ProvenanceRecord | null;
  error: unknown | null;
}

/**
 * Fetch order provenance without treating failures as "untracked".
 * - Successful response with tracking data: tracked record.
 * - Successful response without tracking data, or 404 (no provenance
 *   resource for the order): untracked record, error null.
 * - Network, authorization, server, or malformed-response failures: record
 *   null and the error is returned so the UI can show a retryable error.
 */
export async function fetchOrderProvenanceWithError(
  orderId: string,
): Promise<OrderProvenanceResult> {
  try {
    const data: unknown = await apiRequest<unknown>(
      `/orders/${orderId}/provenance`,
    );
    assertProvenancePayload(data);
    return { record: normalizeProvenance(data, { orderId }), error: null };
  } catch (error) {
    if (isApiRequestError(error) && error.status === 404) {
      return { record: untrackedProvenance({ orderId }), error: null };
    }
    return { record: null, error };
  }
}

function assertProvenancePayload(
  data: unknown,
): asserts data is Partial<ProvenanceRecord> {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Malformed provenance response");
  }
  const { milestones } = data as Partial<ProvenanceRecord>;
  if (
    milestones !== undefined &&
    milestones !== null &&
    !Array.isArray(milestones)
  ) {
    throw new Error("Malformed provenance response");
  }
}

export interface ProductProvenanceResult {
  record: ProvenanceRecord | null;
  error: unknown | null;
}

export async function fetchProductProvenanceWithError(
  productId: string,
): Promise<ProductProvenanceResult> {
  try {
    const data = await apiRequest<Partial<ProvenanceRecord>>(
      `/products/${productId}/provenance`,
    );
    return { record: normalizeProvenance(data, { productId }), error: null };
  } catch (error) {
    return { record: null, error };
  }
}

export async function fetchProductProvenance(
  productId: string,
): Promise<ProvenanceRecord> {
  const { record } = await fetchProductProvenanceWithError(productId);
  return record ?? untrackedProvenance({ productId });
}

function untrackedProvenance(ids: {
  orderId?: string;
  productId?: string;
}): ProvenanceRecord {
  const path = ids.orderId
    ? `/orders/${ids.orderId}`
    : `/market/${ids.productId}`;
  return {
    ...ids,
    farmerAddress: null,
    farmerName: null,
    batchId: null,
    harvestDate: null,
    originLocation: null,
    milestones: EMPTY_PROVENANCE_MILESTONES,
    shareUrl: `${publicBaseUrl()}${path}`,
    tracked: false,
  };
}

function normalizeProvenance(
  data: Partial<ProvenanceRecord>,
  ids: { orderId?: string; productId?: string },
): ProvenanceRecord {
  const path = ids.orderId
    ? `/orders/${ids.orderId}`
    : `/market/${ids.productId}`;
  const tracked = Boolean(
    data.tracked ??
      data.batchId ??
      data.harvestDate ??
      (data.milestones && data.milestones.length > 0),
  );

  return {
    orderId: data.orderId ?? ids.orderId,
    productId: data.productId ?? ids.productId,
    farmerAddress: data.farmerAddress ?? null,
    farmerName: data.farmerName ?? null,
    batchId: data.batchId ?? null,
    harvestDate: data.harvestDate ?? null,
    originLocation: data.originLocation ?? null,
    milestones:
      data.milestones && data.milestones.length > 0
        ? data.milestones
        : EMPTY_PROVENANCE_MILESTONES,
    shareUrl: data.shareUrl ?? `${publicBaseUrl()}${path}`,
    tracked,
  };
}
