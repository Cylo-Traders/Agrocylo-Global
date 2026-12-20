import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database.js';
import { ApiError } from '../http/errors.js';
import { requireWallet, requireAnyRole, type WalletRequest } from '../middleware/walletAuth.js';
import {
  DEPOSIT_STATUS,
  getRentalDepositSettlements,
  hasPositiveDeposit,
  returnEquipmentAndSettleDeposit,
} from '../services/equipmentRentalService.js';

const router = Router();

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

// List equipment/inputs with filtering
router.get('/equipment/listings', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { listingType, ownerWallet } = req.query;

    const where: Record<string, unknown> = { isAvailable: true };
    if (listingType) where.listingType = String(listingType);
    if (ownerWallet) where.ownerWallet = String(ownerWallet);

    const listings = await prisma.equipmentListing.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { rentals: true },
    });

    res.json(listings);
  } catch (err) {
    next(err);
  }
});

// Rent equipment / tools with deposit
router.post('/equipment/rent', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { listingId, renterWallet, startDate, endDate } = req.body;

    if (!listingId || !renterWallet || !startDate || !endDate) {
      throw new ApiError(
        400,
        'Validation Error',
        'listingId, renterWallet, startDate, and endDate are required'
      );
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
          renterWallet,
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
});

// Return equipment and settle deposit refund or authorized damage forfeit
router.post(
  '/equipment/rentals/:id/return',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.walletAddress) {
        throw new ApiError(401, 'Unauthorized', 'Missing authenticated wallet');
      }

      const id = String(req.params.id ?? '');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const confirmCondition =
        body.confirmCondition === undefined ? true : (body.confirmCondition as boolean);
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

      const result = await returnEquipmentAndSettleDeposit({
        rentalId: id,
        callerWallet: req.walletAddress,
        callerRole: req.walletRole,
        confirmCondition,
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
