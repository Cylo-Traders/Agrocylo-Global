import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database.js';
import { ApiError } from '../http/errors.js';
import { requireWallet, requireAnyRole, type WalletRequest } from '../middleware/walletAuth.js';
import { NEXT_CURSOR_HEADER, parsePageParams } from '../http/pagination.js';
import {
  DEPOSIT_STATUS,
  getRentalDepositSettlements,
  hasPositiveDeposit,
  returnEquipmentAndSettleDeposit,
} from '../services/equipmentRentalService.js';

const router = Router();

// Wallet addresses are case-insensitive for ownership checks.
function sameWallet(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

// Create new Equipment/Input/Tool listing
router.post(
  '/equipment/listings',
  requireWallet,
  requireAnyRole('FARMER'),
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      const {
        ownerWallet,
        title,
        description,
        listingType,
        pricePerUnit,
        depositAmount = 0,
        currency,
        unit,
        location,
      } = req.body;

      if (
        !ownerWallet ||
        !title ||
        !listingType ||
        pricePerUnit === undefined ||
        !currency ||
        !unit
      ) {
        throw new ApiError(
          400,
          'Validation Error',
          'ownerWallet, title, listingType, pricePerUnit, currency, and unit are required'
        );
      }

      if (ownerWallet !== req.walletAddress) {
        throw new ApiError(403, 'Forbidden', 'ownerWallet does not match the authenticated wallet');
      }

      if (!['SEED', 'TOOL', 'EQUIPMENT_RENTAL'].includes(listingType)) {
        throw new ApiError(
          400,
          'Invalid Listing Type',
          'listingType must be SEED, TOOL, or EQUIPMENT_RENTAL'
        );
      }

      // Validate depositAmount precision: Soroban stroops support max 7 decimal places
      if (depositAmount !== undefined && depositAmount !== null && depositAmount !== '') {
        const depositStr = String(depositAmount);
        const decimalMatch = depositStr.match(/^\d+(\.\d+)?$/);
        if (decimalMatch) {
          const [, , frac = ''] = depositStr.split('.');
          if (frac.length > 7) {
            throw new ApiError(
              400,
              'Validation Error',
              `Deposit amount exceeds maximum precision of 7 decimal places. Got ${frac.length} fractional digits.`
            );
          }
        }
      }

      const listing = await prisma.equipmentListing.create({
        data: {
          ownerWallet,
          title,
          description,
          listingType,
          pricePerUnit,
          depositAmount,
          currency,
          unit,
          location,
        },
      });

      res.status(201).json(listing);
    } catch (err) {
      next(err);
    }
  }
);

// List equipment/inputs with filtering (cursor-paginated, newest first).
// Listing pages carry only the active rental windows, not full rental records.
router.get('/equipment/listings', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { listingType, ownerWallet } = req.query;
    const { limit, cursor } = parsePageParams(req.query);

    const where: Record<string, unknown> = { isAvailable: true };
    if (listingType) where.listingType = String(listingType);
    if (ownerWallet) where.ownerWallet = String(ownerWallet);

    if (cursor) {
      const cursorListing = await prisma.equipmentListing.findFirst({
        where: { ...where, id: cursor },
        select: { id: true },
      });
      if (!cursorListing) {
        throw new ApiError(400, 'Invalid Cursor', 'cursor does not match a listing in this result set');
      }
    }

    const rows = await prisma.equipmentListing.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: {
        rentals: {
          where: { status: 'ACTIVE' },
          select: { startDate: true, endDate: true },
        },
      },
    });

    const listings = rows.slice(0, limit);
    if (rows.length > limit) {
      const lastListing = listings[listings.length - 1];
      if (lastListing) res.setHeader(NEXT_CURSOR_HEADER, lastListing.id);
    }

    res.json(listings);
  } catch (err) {
    next(err);
  }
});

// Rent equipment / tools with deposit. The renter is the authenticated wallet;
// a body `renterWallet` is accepted only if it names that same wallet (#1545).
router.post(
  '/equipment/rent',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
  try {
    const { listingId, renterWallet, startDate, endDate } = req.body;
    const sessionWallet = req.walletAddress as string;

    if (!listingId || !startDate || !endDate) {
      throw new ApiError(400, 'Validation Error', 'listingId, startDate, and endDate are required');
    }
    if (renterWallet && !sameWallet(String(renterWallet), sessionWallet)) {
      throw new ApiError(403, 'Forbidden', 'renterWallet does not match the authenticated wallet');
    }

    const listing = await prisma.equipmentListing.findUnique({ where: { id: listingId } });
    if (!listing) {
      throw new ApiError(404, 'Not Found', 'Equipment listing not found');
    }

    if (listing.listingType !== 'EQUIPMENT_RENTAL') {
      throw new ApiError(
        400,
        'Invalid Listing Type',
        'Only equipment rental listings can be rented'
      );
    }

    if (!listing.isAvailable) {
      throw new ApiError(400, 'Unavailable', 'This equipment is currently unavailable for rental');
    }

    const start = new Date(startDate);
    const end = new Date(endDate);

    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
      throw new ApiError(400, 'Invalid Rental Dates', 'startDate must be before endDate');
    }

    const rental = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${listingId}))`;

      const overlap = await tx.equipmentRental.findFirst({
        where: {
          listingId,
          status: 'ACTIVE',
          startDate: { lt: end },
          endDate: { gt: start },
        },
        select: { id: true },
      });
      if (overlap) {
        throw new ApiError(
          409,
          'Rental Conflict',
          'This equipment is already rented for part of the requested period'
        );
      }

      return tx.equipmentRental.create({
        data: {
          listingId,
          renterWallet: sessionWallet,
          startDate: start,
          endDate: end,
          status: 'ACTIVE',
          depositAmount: listing.depositAmount,
          depositRefunded: false,
          depositStatus: hasPositiveDeposit(listing.depositAmount)
            ? DEPOSIT_STATUS.HELD
            : DEPOSIT_STATUS.NONE,
          ...(typeof req.body.depositEscrowOrderId === 'string' &&
          req.body.depositEscrowOrderId.trim()
            ? { depositEscrowOrderId: req.body.depositEscrowOrderId.trim() }
            : {}),
        },
      });
    });

    res.status(201).json(rental);
  } catch (err) {
    next(err);
  }
  }
);

// Return equipment and trigger deposit refund. Only the renter or the lister may
// return a rental; only the lister may withhold the deposit (#1545).
router.post(
  '/equipment/rentals/:id/return',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id ?? '');
      const body = (req.body ?? {}) as Record<string, unknown>;
      // Validated as a boolean by returnEquipmentAndSettleDeposit.
      const confirmCondition: unknown =
        body.confirmCondition === undefined ? true : body.confirmCondition;
      const damageReason =
        typeof body.damageReason === 'string'
          ? body.damageReason
          : typeof body.reason === 'string'
            ? body.reason
            : undefined;
      const headerIdempotencyKey = req.header('idempotency-key');
      const idempotencyKey =
        (typeof headerIdempotencyKey === 'string' && headerIdempotencyKey.trim()) ||
        (typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : undefined);
      const txHash =
        typeof body.txHash === 'string'
          ? body.txHash
          : typeof body.tx_hash === 'string'
            ? body.tx_hash
            : undefined;
      const signedXdr =
        typeof body.signedXdr === 'string'
          ? body.signedXdr
          : typeof body.signed_xdr === 'string'
            ? body.signed_xdr
            : undefined;
      const escrowOrderId =
        typeof body.escrowOrderId === 'string'
          ? body.escrowOrderId
          : typeof body.escrow_order_id === 'string'
            ? body.escrow_order_id
            : undefined;
      const caller = req.walletAddress as string;

      const rental = await prisma.equipmentRental.findUnique({
        where: { id },
        include: { listing: true },
      });

      if (!rental) {
        throw new ApiError(404, 'Not Found', 'Rental record not found');
      }

      const isRenter = sameWallet(rental.renterWallet, caller);
      const isLister = sameWallet(rental.listing.ownerWallet, caller);
      if (!isRenter && !isLister) {
        throw new ApiError(403, 'Forbidden', 'Only the renter or the lister can return this rental');
      }
      const withholdDeposit = confirmCondition === false || confirmCondition === 'false';
      if (withholdDeposit && !isLister) {
        throw new ApiError(403, 'Forbidden', 'Only the lister can withhold the deposit');
      }

      // A returned rental whose deposit entered settlement goes on to the service, which
      // retries pending or failed settlements and rejects ones already settled.
      const inSettlement = (
        [
          DEPOSIT_STATUS.REFUND_PENDING,
          DEPOSIT_STATUS.REFUND_FAILED,
          DEPOSIT_STATUS.REFUNDED,
          DEPOSIT_STATUS.FORFEIT_PENDING,
          DEPOSIT_STATUS.FORFEIT_FAILED,
          DEPOSIT_STATUS.FORFEITED,
        ] as readonly string[]
      ).includes(rental.depositStatus ?? '');
      if (rental.status === 'RETURNED' && !inSettlement) {
        throw new ApiError(400, 'Already Returned', 'This rental has already been returned');
      }

      const result = await returnEquipmentAndSettleDeposit({
        rentalId: id,
        callerWallet: caller,
        callerRole: req.walletRole,
        confirmCondition: confirmCondition as boolean,
        damageReason,
        idempotencyKey,
        txHash,
        signedXdr,
        escrowOrderId,
      });

      res.status(result.httpStatus).json({
        rental: result.rental,
        settlement: result.settlement,
        idempotent: result.idempotent,
        retryable: result.retryable,
        message: result.message,
        ...(result.error ? { error: result.error } : {}),
      });
    } catch (err) {
      next(err);
    }
  }
);

// Private rental view for the authenticated wallet (#1597). Public listing
// pages only carry active rental windows (startDate/endDate) so renter
// identities never leak; the renter and the lister read rental ids, status and
// deposit state here instead, along with whether they may confirm the return.
const RENTAL_STATUSES = ['ACTIVE', 'RETURNED'] as const;

router.get(
  '/equipment/rentals',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      const caller = req.walletAddress;
      if (!caller) {
        throw new ApiError(401, 'Unauthorized', 'Missing authenticated wallet');
      }

      const { status, listingId } = req.query;
      if (
        status !== undefined &&
        !(RENTAL_STATUSES as readonly string[]).includes(String(status))
      ) {
        throw new ApiError(400, 'Validation Error', 'status must be ACTIVE or RETURNED');
      }

      const rentals = await prisma.equipmentRental.findMany({
        where: {
          OR: [
            { renterWallet: { equals: caller, mode: 'insensitive' } },
            { listing: { ownerWallet: { equals: caller, mode: 'insensitive' } } },
          ],
          ...(status !== undefined ? { status: String(status) } : {}),
          ...(listingId !== undefined ? { listingId: String(listingId) } : {}),
        },
        orderBy: [{ startDate: 'desc' }, { id: 'desc' }],
        take: 100,
        select: {
          id: true,
          listingId: true,
          renterWallet: true,
          startDate: true,
          endDate: true,
          status: true,
          depositAmount: true,
          depositStatus: true,
          depositRefunded: true,
          listing: { select: { ownerWallet: true, title: true, currency: true } },
        },
      });

      res.json(
        rentals.map(({ listing, ...rental }) => {
          const isLister = sameWallet(listing.ownerWallet, caller);
          return {
            ...rental,
            listingTitle: listing.title,
            currency: listing.currency,
            role: isLister ? 'LISTER' : 'RENTER',
            // Returns are confirmed by the lister, who settles the deposit
            // (see returnEquipmentAndSettleDeposit).
            canReturn: isLister && rental.status === 'ACTIVE',
          };
        })
      );
    } catch (err) {
      next(err);
    }
  }
);

// Inspect deposit settlement status and audit history for a rental
router.get(
  '/equipment/rentals/:id/deposit',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.walletAddress) {
        throw new ApiError(401, 'Unauthorized', 'Missing authenticated wallet');
      }

      const audit = await getRentalDepositSettlements(
        String(req.params.id ?? ''),
        req.walletAddress,
        req.walletRole
      );
      res.json(audit);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
