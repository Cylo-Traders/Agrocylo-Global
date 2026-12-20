import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database.js';
import { ApiError } from '../http/errors.js';
import { requireWallet, requireAnyRole, type WalletRequest } from '../middleware/walletAuth.js';
import { NEXT_CURSOR_HEADER, parsePageParams } from '../http/pagination.js';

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
      res.setHeader(NEXT_CURSOR_HEADER, listings[listings.length - 1].id);
    }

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
        },
      });
    });

    res.status(201).json(rental);
  } catch (err) {
    next(err);
  }
});

// Return equipment and trigger deposit refund
router.post(
  '/equipment/rentals/:id/return',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;
      const { confirmCondition = true } = req.body;

      const rental = await prisma.equipmentRental.findUnique({
        where: { id },
        include: { listing: true },
      });

      if (!rental) {
        throw new ApiError(404, 'Not Found', 'Rental record not found');
      }

      if (rental.status === 'RETURNED') {
        throw new ApiError(400, 'Already Returned', 'This rental has already been returned');
      }

      const updatedRental = await prisma.equipmentRental.update({
        where: { id },
        data: {
          status: 'RETURNED',
          depositRefunded: confirmCondition,
        },
      });

      res.json({
        rental: updatedRental,
        message: confirmCondition
          ? `Equipment returned successfully. Deposit of ${rental.depositAmount} ${rental.listing.currency} refunded.`
          : `Equipment returned. Deposit withheld pending damage inspection.`,
      });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
