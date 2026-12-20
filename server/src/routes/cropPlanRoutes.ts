import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database.js';
import { ApiError } from '../http/errors.js';
import { requireWallet, requireAnyRole, type WalletRequest } from '../middleware/walletAuth.js';
import { NEXT_CURSOR_HEADER, parsePageParams } from '../http/pagination.js';

const router = Router();

/** Buyer aggregates with fewer plans than this are withheld so a single farmer's plan is never exposed. */
const MIN_AGGREGATE_PLAN_COUNT = 2;

function assertBodyWalletMatchesSession(req: WalletRequest, bodyWallet: unknown): void {
  if (bodyWallet && String(bodyWallet) !== req.walletAddress) {
    throw new ApiError(403, 'Forbidden', 'Body wallet does not match the authenticated wallet');
  }
}

// Create a new CropPlan
router.post(
  '/crop-plans',
  requireWallet,
  requireAnyRole('FARMER'),
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      const {
        farmerWallet,
        cropName,
        plantedDate,
        expectedHarvestStart,
        expectedHarvestEnd,
        expectedVolume,
        unit,
        region,
        linkedCampaignId,
        reminderDaysBefore = 7,
      } = req.body;

      assertBodyWalletMatchesSession(req, farmerWallet);

      const sessionWallet = req.walletAddress as string;

      if (!cropName || !plantedDate || !expectedHarvestStart || !expectedHarvestEnd) {
        throw new ApiError(
          400,
          'Validation Error',
          'cropName, plantedDate, expectedHarvestStart, and expectedHarvestEnd are required'
        );
      }

      const pDate = new Date(plantedDate);
      const hStart = new Date(expectedHarvestStart);
      const hEnd = new Date(expectedHarvestEnd);

      if (isNaN(pDate.getTime()) || isNaN(hStart.getTime()) || isNaN(hEnd.getTime())) {
        throw new ApiError(400, 'Invalid Date', 'Provided dates are invalid');
      }

      if (pDate > hStart) {
        throw new ApiError(
          400,
          'Invalid Date Range',
          'Planted date cannot be after expected harvest start date'
        );
      }

      if (hStart > hEnd) {
        throw new ApiError(
          400,
          'Invalid Date Range',
          'Expected harvest start date cannot be after harvest end date'
        );
      }

      const cropPlan = await prisma.cropPlan.create({
        data: {
          farmerWallet: sessionWallet,
          cropName,
          plantedDate: pDate,
          expectedHarvestStart: hStart,
          expectedHarvestEnd: hEnd,
          expectedVolume: expectedVolume ? parseFloat(expectedVolume) : null,
          unit,
          region,
          linkedCampaignId,
          reminderDaysBefore,
        },
      });

      res.status(201).json(cropPlan);
    } catch (err) {
      next(err);
    }
  }
);

// List the authenticated farmer's own crop plans (cursor-paginated).
// Individual plans are never exposed anonymously; buyer discovery uses /crop-plans/aggregate.
router.get(
  '/crop-plans',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      const { farmerWallet, region } = req.query;
      const sessionWallet = req.walletAddress as string;

      if (farmerWallet && String(farmerWallet) !== sessionWallet) {
        throw new ApiError(
          403,
          'Forbidden',
          'farmerWallet does not match the authenticated wallet'
        );
      }

      const { limit, cursor } = parsePageParams(req.query);

      const where: Record<string, unknown> = { farmerWallet: sessionWallet };
      if (region) where.region = String(region);

      if (cursor) {
        const cursorPlan = await prisma.cropPlan.findFirst({
          where: { ...where, id: cursor },
          select: { id: true },
        });
        if (!cursorPlan) {
          throw new ApiError(400, 'Invalid Cursor', 'cursor does not match a plan in this listing');
        }
      }

      const rows = await prisma.cropPlan.findMany({
        where,
        orderBy: [{ expectedHarvestStart: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      const cropPlans = rows.slice(0, limit);
      if (rows.length > limit) {
        res.setHeader(NEXT_CURSOR_HEADER, cropPlans[cropPlans.length - 1].id);
      }

      res.json(cropPlans);
    } catch (err) {
      next(err);
    }
  }
);

// Non-PII aggregate harvest volume view for buyers
router.get('/crop-plans/aggregate', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { region, cropName, month, year } = req.query;

    const where: Record<string, unknown> = {};
    if (region) where.region = String(region);
    if (cropName) where.cropName = String(cropName);

    if (month && year) {
      const startDate = new Date(Number(year), Number(month) - 1, 1);
      const endDate = new Date(Number(year), Number(month), 0, 23, 59, 59);
      where.expectedHarvestStart = { gte: startDate, lte: endDate };
    }

    const cropPlans = await prisma.cropPlan.findMany({
      where,
      select: {
        cropName: true,
        expectedVolume: true,
        unit: true,
        region: true,
        expectedHarvestStart: true,
        expectedHarvestEnd: true,
      },
    });

    const summary = cropPlans.reduce(
      (acc, plan) => {
        const key = `${plan.cropName}_${plan.unit || 'units'}`;
        if (!acc[key]) {
          acc[key] = {
            cropName: plan.cropName,
            totalExpectedVolume: 0,
            unit: plan.unit || 'units',
            region: plan.region,
            planCount: 0,
          };
        }
        acc[key].totalExpectedVolume += plan.expectedVolume || 0;
        acc[key].planCount += 1;
        return acc;
      },
      {} as Record<
        string,
        {
          cropName: string;
          totalExpectedVolume: number;
          unit: string;
          region: string | null;
          planCount: number;
        }
      >
    );

    res.json({
      region: region || 'All Regions',
      aggregates: Object.values(summary).filter(
        (group) => group.planCount >= MIN_AGGREGATE_PLAN_COUNT
      ),
    });
  } catch (err) {
    next(err);
  }
});

// Trigger/check harvest reminder for a crop plan
router.post(
  '/crop-plans/:id/reminder',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      const plan = await prisma.cropPlan.findUnique({ where: { id } });
      if (!plan) {
        throw new ApiError(404, 'Not Found', 'Crop plan not found');
      }

      // Only the owning farmer may trigger their reminder; a non-owner must not be able to consume it.
      if (plan.farmerWallet !== req.walletAddress) {
        throw new ApiError(403, 'Forbidden', 'Only the owning farmer can trigger this reminder');
      }

      const now = new Date();
      const daysUntilHarvest = Math.ceil(
        (plan.expectedHarvestStart.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
      );

      let reminderTriggered = false;
      let reminderStatus: 'sent' | 'already-sent' | 'pending' = plan.reminderSent
        ? 'already-sent'
        : 'pending';

      if (daysUntilHarvest <= plan.reminderDaysBefore && !plan.reminderSent) {
        const result = await prisma.$transaction(async (tx) => {
          const claim = await tx.cropPlan.updateMany({
            where: { id, reminderSent: false },
            data: { reminderSent: true },
          });
          if (claim.count !== 1) return false;

          await tx.notification.create({
            data: {
              walletAddress: plan.farmerWallet,
              message: `Reminder: Your ${plan.cropName} harvest is expected in ${daysUntilHarvest} days. Consider listing your produce or opening a campaign now!`,
              type: 'HARVEST_REMINDER',
            },
          });
          return true;
        });
        reminderTriggered = result;
        reminderStatus = result ? 'sent' : 'already-sent';
      }

      res.json({
        cropPlanId: id,
        daysUntilHarvest,
        reminderTriggered,
        reminderSent: plan.reminderSent || reminderTriggered,
        reminderStatus,
      });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
