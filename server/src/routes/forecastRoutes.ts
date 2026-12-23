import { Router } from 'express';
import type { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { requireWallet, type WalletRequest } from '../middleware/walletAuth.js';

const router = Router();

const MAX_OBSERVATIONS = 100;

function seasonFor(date: Date): string {
  const quarter = Math.floor(date.getUTCMonth() / 3) + 1;
  return `${date.getUTCFullYear()} Q${quarter}`;
}

/**
 * Timestamped, provenanced inputs for the farmer forecast dashboard.
 *
 * - Price observations come from recorded PriceHistory rows for matching
 *   products (real sale events, never listing guesses).
 * - Yield inputs come from the authenticated farmer's crop plans. They are
 *   estimates only: `actual` is always null because no observed-yield source
 *   exists yet.
 */
router.get(
  '/forecast/observations',
  requireWallet,
  async (req: WalletRequest, res: Response, next: NextFunction) => {
    try {
      const crop = typeof req.query.crop === 'string' ? req.query.crop.trim() : '';
      const region = typeof req.query.region === 'string' ? req.query.region.trim() : '';
      const currency = typeof req.query.currency === 'string' ? req.query.currency.trim() : '';

      const productWhere: Prisma.ProductWhereInput = {};
      if (region) productWhere.location = { equals: region, mode: 'insensitive' };
      if (currency) productWhere.currency = currency;
      if (crop) {
        productWhere.OR = [
          { name: { equals: crop, mode: 'insensitive' } },
          { category: { equals: crop, mode: 'insensitive' } },
        ];
      }

      const priceRows = await prisma.priceHistory.findMany({
        where: Object.keys(productWhere).length ? { product: productWhere } : undefined,
        orderBy: { timestamp: 'asc' },
        take: MAX_OBSERVATIONS,
        select: {
          price: true,
          currency: true,
          timestamp: true,
          product: { select: { name: true, category: true, location: true } },
        },
      });

      const priceObservations = priceRows.flatMap((row) => {
        const price = Number(row.price);
        if (!Number.isFinite(price) || price <= 0) return [];
        const observedAt = row.timestamp.toISOString();
        return [
          {
            period: observedAt.slice(0, 10),
            price,
            observedAt,
            source: `price_history:${row.currency}`,
          },
        ];
      });

      const cropPlanWhere: Prisma.CropPlanWhereInput = {
        farmerWallet: req.walletAddress as string,
      };
      if (crop) {
        cropPlanWhere.cropName = { equals: crop, mode: 'insensitive' };
      }
      if (region) {
        cropPlanWhere.region = { equals: region, mode: 'insensitive' };
      }

      const cropPlans = await prisma.cropPlan.findMany({
        where: cropPlanWhere,
        orderBy: [{ expectedHarvestStart: 'asc' }, { id: 'asc' }],
        take: MAX_OBSERVATIONS,
        select: {
          cropName: true,
          expectedHarvestStart: true,
          expectedVolume: true,
          unit: true,
          region: true,
          createdAt: true,
        },
      });

      const yieldEstimates = cropPlans.flatMap((plan) => {
        const estimated = plan.expectedVolume;
        if (estimated == null || !Number.isFinite(estimated) || estimated <= 0) return [];
        const harvest = new Date(plan.expectedHarvestStart);
        return [
          {
            season: `${plan.cropName} ${seasonFor(harvest)}`,
            crop: plan.cropName,
            region: plan.region ?? null,
            estimated,
            actual: null,
            observedAt: plan.createdAt.toISOString(),
            source: 'crop_plan',
          },
        ];
      });

      res.status(200).json({
        priceObservations,
        yieldEstimates,
      });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
