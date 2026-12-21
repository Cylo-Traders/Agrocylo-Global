import { apiRequest } from "@/lib/apiHelper";

/**
 * Equipment marketplace API contracts (#1597).
 *
 * Public listing pages only expose *when* a listing is booked — never who
 * rented it — so each listing carries bare rental windows. Rental ids,
 * status and deposit state are only available to the renter and the lister
 * through the authenticated `GET /equipment/rentals` view.
 */

export type ListingType = "SEED" | "TOOL" | "EQUIPMENT_RENTAL";

/** An active rental window as returned on public listing pages. */
export interface RentalWindow {
  startDate: string;
  endDate: string;
}

export interface EquipmentListing {
  id: string;
  ownerWallet: string;
  title: string;
  description?: string | null;
  listingType: ListingType;
  pricePerUnit: string | number;
  depositAmount: string | number;
  currency: string;
  unit: string;
  location?: string | null;
  isAvailable: boolean;
  rentals?: RentalWindow[];
}

export type RentalStatus = "ACTIVE" | "RETURNED";

/** A rental as seen by its renter or lister (`GET /equipment/rentals`). */
export interface MyEquipmentRental {
  id: string;
  listingId: string;
  listingTitle: string;
  renterWallet: string;
  startDate: string;
  endDate: string;
  status: RentalStatus | string;
  depositAmount: string | number;
  depositStatus: string;
  depositRefunded: boolean;
  currency: string;
  role: "RENTER" | "LISTER";
  canReturn: boolean;
}

export interface ReturnRentalResponse {
  rental: Record<string, unknown>;
  settlement: Record<string, unknown> | null;
  idempotent: boolean;
  retryable: boolean;
  message: string;
  error?: string;
}

export interface CreateListingInput {
  ownerWallet: string;
  title: string;
  description?: string;
  listingType: ListingType;
  pricePerUnit: number;
  depositAmount: number;
  currency: string;
  unit: string;
}

export interface RentEquipmentInput {
  listingId: string;
  renterWallet?: string;
  startDate: string;
  endDate: string;
}

export function fetchEquipmentListings(listingType?: ListingType): Promise<EquipmentListing[]> {
  const query = listingType ? `?listingType=${encodeURIComponent(listingType)}` : "";
  return apiRequest<EquipmentListing[]>(`/equipment/listings${query}`);
}

export function fetchMyEquipmentRentals(): Promise<MyEquipmentRental[]> {
  return apiRequest<MyEquipmentRental[]>("/equipment/rentals");
}

export function createEquipmentListing(input: CreateListingInput): Promise<EquipmentListing> {
  return apiRequest<EquipmentListing>("/equipment/listings", { method: "POST", body: input });
}

export function rentEquipment(input: RentEquipmentInput): Promise<unknown> {
  return apiRequest("/equipment/rent", { method: "POST", body: input });
}

export function returnEquipmentRental(rentalId: string): Promise<ReturnRentalResponse> {
  return apiRequest<ReturnRentalResponse>(
    `/equipment/rentals/${encodeURIComponent(rentalId)}/return`,
    { method: "POST", body: { confirmCondition: true } },
  );
}
