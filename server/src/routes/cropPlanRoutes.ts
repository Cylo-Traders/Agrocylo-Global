import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database.js';
import { ApiError } from '../http/errors.js';
import { requireWallet, requireAnyRole, type WalletRequest } from '../middleware/walletAuth.js';
import { NEXT_CURSOR_HEADER, parsePageParams } from '../http/pagination.js';

// Aggregates are published only for groups with at least this many distinct farmers,
// so a figure cannot be traced back to one or two of them (#1605).
const MIN_AGGREGATE_FARMER_COUNT = 3;

const router = Router();

const MAX_REMINDER_DAYS = 365;
const MIN_YEAR = 1970;
const MAX_YEAR = 2100;

// Accepts a finite positive number or a plain decimal string. Rejects partial
// strings such as "12kg", which parseFloat would silently truncate (#1551).
function parseExpectedVolume(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const text = typeof value === 'number' ? String(value) : String(value).trim();
  if (typeof value !== 'number' && !/^\d+(\.\d+)?$/.test(text)) {
    throw new ApiError(400, 'Validation Error', 'expectedVolume must be a positive number');
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ApiError(400, 'Validation Error', 'expectedVolume must be a positive number');
  }
  return n;
}

function parseReminderDays(value: unknown): number {
  const n = typeof value === 'number' ? value : /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > MAX_REMINDER_DAYS) {
    throw new ApiError(
      400,
      'Validation Error',
      `reminderDaysBefore must be a whole number from 0 to ${MAX_REMINDER_DAYS}`
    );
  }
  return n;
}

// Month and year are optional together; when given, both must be in range.
function parseMonthYear(month: unknown, year: unknown): { month: number; year: number } | null {
  if (month === undefined && year === undefined) return null;
  const m = /^\d{1,2}$/.test(String(month)) ? Number(month) : NaN;
  const y = /^\d{4}$/.test(String(year)) ? Number(year) : NaN;
  if (!(m >= 1 && m <= 12) || !(y >= MIN_YEAR && y <= MAX_YEAR)) {
    throw new ApiError(
      400,
      'Validation Error',
      `month must be 1-12 and year must be ${MIN_YEAR}-${MAX_YEAR}`
    );
  }
  return { month: m, year: y };
}

function assertBodyWalletMatchesSession(req: WalletRequest, bodyWallet: unknown): void {
  if (bodyWallet && String(bodyWallet) !== req.walletAddress) {
    throw new ApiError(403, 'Forbidden', 'Body wallet does not match the authenticated wallet');
  }
}

// Validate crop name: non-empty string, max 100 characters
function validateCropName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'Validation Error', 'cropName must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    throw new ApiError(
      400,
      'Validation Error',
      'cropName must be between 1 and 100 characters'
    );
  }
  return trimmed;
}

// Validate unit: non-empty string, max 50 characters
function validateUnit(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'Validation Error', 'unit must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 50) {
    throw new ApiError(
      400,
      'Validation Error',
      'unit must be between 1 and 50 characters'
    );
  }
  return trimmed;
}

// Validate region: non-empty string, max 100 characters
function validateRegion(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'Validation Error', 'region must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    throw new ApiError(
      400,
      'Validation Error',
      'region must be between 1 and 100 characters'
    );
  }
  return trimmed;
}

// Validate linked campaign ID: must be a valid UUID
function validateLinkedCampaignId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'Validation Error', 'linkedCampaignId must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ApiError(400, 'Validation Error', 'linkedCampaignId must not be empty');
  }
  // Basic UUID v4 pattern validation (8-4-4-4-12 format)
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidPattern.test(trimmed)) {
    throw new ApiError(400, 'Validation Error', 'linkedCampaignId must be a valid UUID');
  }
  return trimmed;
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
        reminderDaysBefore,
      } = req.body;

      assertBodyWalletMatchesSession(req, farmerWallet);
      const volume = parseExpectedVolume(expectedVolume);
      const reminderDays = reminderDaysBefore === undefined ? 7 : parseReminderDays(reminderDaysBefore);

      const sessionWallet = req.walletAddress as string;

      const validatedCropName = validateCropName(cropName);
      const validatedUnit = validateUnit(unit);
      const validatedRegion = validateRegion(region);
      const validatedLinkedCampaignId = validateLinkedCampaignId(linkedCampaignId);

      if (!validatedCropName || !plantedDate || !expectedHarvestStart || !expectedHarvestEnd) {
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
          cropName: validatedCropName,
          plantedDate: pDate,
          expectedHarvestStart: hStart,
          expectedHarvestEnd: hEnd,
          expectedVolume: volume,
          unit: validatedUnit,
          region: validatedRegion,
          linkedCampaignId: validatedLinkedCampaignId,
          reminderDaysBefore: reminderDays,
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
        const lastPlan = cropPlans[cropPlans.length - 1];
        if (lastPlan) res.setHeader(NEXT_CURSOR_HEADER, lastPlan.id);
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

    const monthYear = parseMonthYear(month, year);
    if (monthYear) {
      const startDate = new Date(monthYear.year, monthYear.month - 1, 1);
      const endDate = new Date(monthYear.year, monthYear.month, 0, 23, 59, 59);
      where.expectedHarvestStart = { gte: startDate, lte: endDate };
    }

    const cropPlans = await prisma.cropPlan.findMany({
      where,
      select: {
        farmerWallet: true,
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
        // Region is part of the key so plans from different regions are never summed under one label (#1552).
        const key = `${plan.cropName}|${plan.unit || 'units'}|${plan.region ?? ''}`;
        if (!acc[key]) {
          acc[key] = {
            cropName: plan.cropName,
            totalExpectedVolume: 0,
            unit: plan.unit || 'units',
            region: plan.region ?? null,
            planCount: 0,
            farmers: new Set<string>(),
          };
        }
        acc[key].totalExpectedVolume += plan.expectedVolume || 0;
        acc[key].planCount += 1;
        acc[key].farmers.add(String(plan.farmerWallet).toLowerCase());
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
          farmers: Set<string>;
        }
      >
    );

    res.json({
      region: region || 'All Regions',
      aggregates: Object.values(summary)
        .filter((group) => group.farmers.size >= MIN_AGGREGATE_FARMER_COUNT)
        .map(({ farmers: _farmers, ...group }) => group),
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
