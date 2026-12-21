/**
 * Exercises the REAL generated Prisma client against a live database
 * (see .github/workflows/ci.yml, "server-integration" job) instead of the
 * hand-mocked prisma used by the route unit tests. Catches schema/migration
 * drift — e.g. a model referenced by routes but never migrated — that
 * mocked tests cannot detect (Issue #684).
 */
import { randomUUID } from 'crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from './config/database.js';
import { ReferralService } from './services/referralService.js';

describe('Prisma schema/migration parity (Issue #684)', () => {
  const cropPlanIds: string[] = [];
  const listingIds: string[] = [];
  const referralIds: string[] = [];

  afterAll(async () => {
    await prisma.feeCredit.deleteMany({ where: { sourceReferralId: { in: referralIds } } });
    await prisma.referral.deleteMany({ where: { id: { in: referralIds } } });
    await prisma.equipmentListing.deleteMany({ where: { id: { in: listingIds } } });
    await prisma.cropPlan.deleteMany({ where: { id: { in: cropPlanIds } } });
    await prisma.$disconnect();
  });

  it('creates and reads a CropPlan', async () => {
    const farmerWallet = `GTEST${randomUUID().replace(/-/g, '').slice(0, 50).toUpperCase()}`;
    const created = await prisma.cropPlan.create({
      data: {
        farmerWallet,
        cropName: 'Cassava',
        plantedDate: new Date('2026-01-01'),
        expectedHarvestStart: new Date('2026-06-01'),
        expectedHarvestEnd: new Date('2026-06-30'),
        expectedVolume: 500,
        unit: 'kg',
        region: 'South-East',
      },
    });
    cropPlanIds.push(created.id);

    const found = await prisma.cropPlan.findUnique({ where: { id: created.id } });
    expect(found?.farmerWallet).toBe(farmerWallet);
  });

  it('creates an EquipmentListing, rents it, and cascades delete to EquipmentRental', async () => {
    const ownerWallet = `GTEST${randomUUID().replace(/-/g, '').slice(0, 50).toUpperCase()}`;
    const listing = await prisma.equipmentListing.create({
      data: {
        ownerWallet,
        title: 'Tractor',
        listingType: 'EQUIPMENT_RENTAL',
        pricePerUnit: '10.00',
        depositAmount: '100.00',
        currency: 'USDC',
        unit: 'day',
      },
    });
    listingIds.push(listing.id);

    const rental = await prisma.equipmentRental.create({
      data: {
        listingId: listing.id,
        renterWallet: `GTEST${randomUUID().replace(/-/g, '').slice(0, 50).toUpperCase()}`,
        startDate: new Date('2026-08-01'),
        endDate: new Date('2026-08-05'),
        depositAmount: listing.depositAmount,
      },
    });
    expect(rental.depositStatus).toBe('HELD');
    expect(rental.depositRefunded).toBe(false);

    const settlement = await prisma.equipmentDepositSettlement.create({
      data: {
        rentalId: rental.id,
        idempotencyKey: `test-settle-${randomUUID()}`,
        action: 'REFUND',
        status: 'PENDING',
        amount: listing.depositAmount,
        currency: listing.currency,
        recipientWallet: rental.renterWallet,
        authorizedBy: ownerWallet,
      },
    });

    const withRentals = await prisma.equipmentListing.findUnique({
      where: { id: listing.id },
      include: { rentals: { include: { depositSettlements: true } } },
    });
    expect(withRentals?.rentals.map((r) => r.id)).toContain(rental.id);
    expect(withRentals?.rentals[0]?.depositSettlements.map((s) => s.id)).toContain(settlement.id);

    await prisma.equipmentListing.delete({ where: { id: listing.id } });
    const orphanRental = await prisma.equipmentRental.findUnique({ where: { id: rental.id } });
    expect(orphanRental).toBeNull();
    const orphanSettlement = await prisma.equipmentDepositSettlement.findUnique({
      where: { id: settlement.id },
    });
    expect(orphanSettlement).toBeNull();
  });

  it('issues only one fee credit for concurrent confirmed activity', async () => {
    const referral = await prisma.referral.create({
      data: {
        referrerWallet: `GREFERRER${randomUUID().replace(/-/g, '').slice(0, 40).toUpperCase()}`,
        refereeWallet: `GREFEREE${randomUUID().replace(/-/g, '').slice(0, 40).toUpperCase()}`,
        code: `TEST${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`,
      },
    });
    referralIds.push(referral.id);

    await Promise.all([
      ReferralService.triggerRewardOnConfirmedActivity({
        refereeWallet: referral.refereeWallet,
        amount: '100000',
        triggerOrderId: 'concurrent-order-a',
      }),
      ReferralService.triggerRewardOnConfirmedActivity({
        refereeWallet: referral.refereeWallet,
        amount: '100000',
        triggerOrderId: 'concurrent-order-b',
      }),
    ]);

    expect(await prisma.feeCredit.count({ where: { sourceReferralId: referral.id } })).toBe(1);
    expect((await prisma.referral.findUnique({ where: { id: referral.id } }))?.status).toBe(
      'REWARDED'
    );
  });
});
