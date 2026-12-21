import crypto from 'node:crypto';
import { prisma } from '../config/database.js';
import logger from '../config/logger.js';
import { ApiError } from '../http/errors.js';
import {
  confirmEquipmentDepositSettlementOnChain,
  isValidSettlementTxHash,
  settleEquipmentDepositOnChain,
  type DepositSettlementAction,
  type EquipmentDepositSettlementOutcome,
} from './equipmentDepositSettlementService.js';

export const DEPOSIT_STATUS = {
  NONE: 'NONE',
  HELD: 'HELD',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED',
  REFUND_FAILED: 'REFUND_FAILED',
  FORFEIT_PENDING: 'FORFEIT_PENDING',
  FORFEITED: 'FORFEITED',
  FORFEIT_FAILED: 'FORFEIT_FAILED',
} as const;

export type DepositStatus = (typeof DEPOSIT_STATUS)[keyof typeof DEPOSIT_STATUS];

export interface ReturnEquipmentInput {
  rentalId: string;
  callerWallet: string;
  callerRole?: string;
  confirmCondition?: boolean;
  damageReason?: string;
  idempotencyKey?: string;
  txHash?: string;
  signedXdr?: string;
  escrowOrderId?: string;
}

export interface ReturnEquipmentResult {
  httpStatus: 200 | 202 | 502;
  rental: Record<string, unknown>;
  settlement: Record<string, unknown> | null;
  idempotent: boolean;
  retryable: boolean;
  message: string;
  error?: string;
}

const IN_FLIGHT_LOCK_WINDOW_MS = 60_000;

export function hasPositiveDeposit(amount: string | number | null | undefined): boolean {
  if (amount === null || amount === undefined) return false;
  const parsed = Number.parseFloat(String(amount));
  return Number.isFinite(parsed) && parsed > 0;
}

function normalizeWallet(wallet: string): string {
  return wallet.trim().toLowerCase();
}

function isAuthorizedForReturn(
  ownerWallet: string,
  callerWallet: string,
  callerRole?: string
): boolean {
  if (callerRole === 'ADMIN') return true;
  return normalizeWallet(ownerWallet) === normalizeWallet(callerWallet);
}

function buildConfirmedMessage(
  action: DepositSettlementAction,
  amount: string,
  currency: string,
  txHash: string
): string {
  if (action === 'REFUND') {
    return `Equipment returned and deposit of ${amount} ${currency} refunded (tx: ${txHash}).`;
  }
  return `Equipment returned. Deposit of ${amount} ${currency} forfeited to owner (tx: ${txHash}).`;
}

function buildPendingMessage(action: DepositSettlementAction): string {
  if (action === 'REFUND') {
    return 'Equipment returned. Deposit refund settlement is pending on-chain confirmation and has not completed yet.';
  }
  return 'Equipment returned. Deposit forfeit settlement is pending on-chain confirmation and has not completed yet.';
}

function buildFailedMessage(action: DepositSettlementAction): string {
  if (action === 'REFUND') {
    return 'Equipment returned, but deposit refund settlement failed. Retry safely to complete the refund.';
  }
  return 'Equipment returned, but deposit forfeit settlement failed. Retry safely to complete the forfeit.';
}

type ClaimPlan =
  | {
      kind: 'IDEMPOTENT_REPLAY';
      rental: Record<string, unknown>;
      settlement: Record<string, unknown>;
      action: DepositSettlementAction;
      amount: string;
      currency: string;
    }
  | {
      kind: 'NO_DEPOSIT';
      rental: Record<string, unknown>;
    }
  | {
      kind: 'EXECUTE_SETTLEMENT';
      mode: 'CONFIRM_PENDING' | 'SUBMIT';
      settlementId: string;
      action: DepositSettlementAction;
      amount: string;
      currency: string;
      recipientWallet: string;
      escrowOrderId: string | null;
      txHash: string | null;
      signedXdr: string | null;
    };

export async function returnEquipmentAndSettleDeposit(
  input: ReturnEquipmentInput
): Promise<ReturnEquipmentResult> {
  const confirmCondition = input.confirmCondition ?? true;
  if (typeof confirmCondition !== 'boolean') {
    throw new ApiError(400, 'Validation Error', 'confirmCondition must be a boolean');
  }

  const action: DepositSettlementAction = confirmCondition ? 'REFUND' : 'FORFEIT';
  const damageReason = input.damageReason?.trim() || undefined;
  const idempotencyKey = input.idempotencyKey?.trim() || undefined;
  const suppliedTxHash = input.txHash?.trim() || undefined;
  const suppliedSignedXdr = input.signedXdr?.trim() || undefined;
  const suppliedEscrowOrderId = input.escrowOrderId?.trim() || undefined;

  if (action === 'FORFEIT' && !damageReason) {
    throw new ApiError(
      400,
      'Validation Error',
      'damageReason is required when forfeiting or withholding a rental deposit'
    );
  }

  const plan: ClaimPlan = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${input.rentalId}))`;

    const rental = await tx.equipmentRental.findUnique({
      where: { id: input.rentalId },
      include: {
        listing: true,
        depositSettlements: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
    });

    if (!rental) {
      throw new ApiError(404, 'Not Found', 'Rental record not found');
    }

    if (!isAuthorizedForReturn(rental.listing.ownerWallet, input.callerWallet, input.callerRole)) {
      throw new ApiError(
        403,
        'Forbidden',
        'Only the equipment owner or an admin can confirm returns and settle rental deposits'
      );
    }

    const amountStr = String(rental.depositAmount);
    const currency = rental.listing.currency;
    const depositStatus = rental.depositStatus ?? DEPOSIT_STATUS.HELD;
    const settlements = Array.isArray(rental.depositSettlements) ? rental.depositSettlements : [];

    // Check explicit idempotency key first so replayed confirmed requests are safely idempotent.
    if (idempotencyKey && typeof tx.equipmentDepositSettlement?.findUnique === 'function') {
      const existingByKey = await tx.equipmentDepositSettlement.findUnique({
        where: { idempotencyKey },
      });
      if (existingByKey) {
        if (existingByKey.rentalId !== rental.id) {
          throw new ApiError(
            409,
            'Idempotency Key Conflict',
            'Idempotency key was already used for a different rental'
          );
        }
        if (existingByKey.action !== action) {
          throw new ApiError(
            422,
            'Idempotency Key Mismatch',
            'Idempotency key cannot be reused with a different deposit action'
          );
        }
        if (existingByKey.status === 'CONFIRMED') {
          return {
            kind: 'IDEMPOTENT_REPLAY',
            rental: rental as unknown as Record<string, unknown>,
            settlement: existingByKey as unknown as Record<string, unknown>,
            action,
            amount: amountStr,
            currency,
          };
        }
      }
    }

    // Zero-deposit rentals do not move funds and must not claim a refund occurred.
    if (!hasPositiveDeposit(rental.depositAmount)) {
      if (rental.status === 'RETURNED') {
        throw new ApiError(409, 'Already Returned', 'This rental has already been returned');
      }
      const updated = await tx.equipmentRental.update({
        where: { id: rental.id },
        data: {
          status: 'RETURNED',
          depositStatus: DEPOSIT_STATUS.NONE,
          depositRefunded: false,
          depositDecisionBy: input.callerWallet,
          depositDecisionReason: damageReason ?? null,
          depositSettledAt: new Date(),
          depositError: null,
        },
      });
      return {
        kind: 'NO_DEPOSIT',
        rental: updated as unknown as Record<string, unknown>,
      };
    }

    // Already terminally settled — reject duplicate return without moving funds again.
    if (depositStatus === DEPOSIT_STATUS.REFUNDED || depositStatus === DEPOSIT_STATUS.FORFEITED) {
      throw new ApiError(
        409,
        'Already Returned',
        `This rental has already been returned and its deposit is already ${depositStatus.toLowerCase()}`
      );
    }

    const recipientWallet = action === 'REFUND' ? rental.renterWallet : rental.listing.ownerWallet;
    const effectiveEscrowOrderId = suppliedEscrowOrderId ?? rental.depositEscrowOrderId ?? null;
    const pendingDepositStatus =
      action === 'REFUND' ? DEPOSIT_STATUS.REFUND_PENDING : DEPOSIT_STATUS.FORFEIT_PENDING;

    // Handle safe retry of a PENDING settlement (re-check on-chain status without double-paying).
    if (
      depositStatus === DEPOSIT_STATUS.REFUND_PENDING ||
      depositStatus === DEPOSIT_STATUS.FORFEIT_PENDING
    ) {
      const expectedPendingAction: DepositSettlementAction =
        depositStatus === DEPOSIT_STATUS.REFUND_PENDING ? 'REFUND' : 'FORFEIT';
      if (expectedPendingAction !== action) {
        throw new ApiError(
          409,
          'Settlement Conflict',
          `Cannot ${action.toLowerCase()} deposit while a ${expectedPendingAction.toLowerCase()} settlement is pending`
        );
      }

      const pendingRecord = settlements.find((s) => s.status === 'PENDING');
      const existingTxHash =
        suppliedTxHash || pendingRecord?.txHash || rental.depositTxHash || null;

      if (!existingTxHash && !suppliedSignedXdr) {
        const createdAtMs = pendingRecord?.createdAt
          ? new Date(pendingRecord.createdAt).getTime()
          : Date.now();
        if (Date.now() - createdAtMs < IN_FLIGHT_LOCK_WINDOW_MS) {
          throw new ApiError(
            409,
            'Settlement In Progress',
            'A deposit settlement is already in progress for this rental'
          );
        }
      }

      if (pendingRecord) {
        return {
          kind: 'EXECUTE_SETTLEMENT',
          mode: existingTxHash ? 'CONFIRM_PENDING' : 'SUBMIT',
          settlementId: pendingRecord.id,
          action,
          amount: amountStr,
          currency,
          recipientWallet,
          escrowOrderId: effectiveEscrowOrderId,
          txHash: existingTxHash,
          signedXdr: existingTxHash ? null : (suppliedSignedXdr ?? null),
        };
      }
    }

    // Initial settlement (HELD) or retry after FAILED (REFUND_FAILED / FORFEIT_FAILED).
    const effectiveIdempotencyKey =
      idempotencyKey && !settlements.some((s) => s.idempotencyKey === idempotencyKey)
        ? idempotencyKey
        : `rental:${rental.id}:${action.toLowerCase()}:${crypto.randomUUID()}`;

    const settlementRecord = await tx.equipmentDepositSettlement.create({
      data: {
        rentalId: rental.id,
        idempotencyKey: effectiveIdempotencyKey,
        action,
        status: 'PENDING',
        amount: amountStr,
        currency,
        recipientWallet,
        authorizedBy: input.callerWallet,
        reason: damageReason ?? null,
        escrowOrderId: effectiveEscrowOrderId,
        txHash: suppliedTxHash ?? null,
      },
    });

    await tx.equipmentRental.update({
      where: { id: rental.id },
      data: {
        status: 'RETURNED',
        depositStatus: pendingDepositStatus,
        depositRefunded: false,
        depositEscrowOrderId: effectiveEscrowOrderId,
        depositDecisionBy: input.callerWallet,
        depositDecisionReason: damageReason ?? rental.depositDecisionReason ?? null,
        depositError: null,
      },
    });

    return {
      kind: 'EXECUTE_SETTLEMENT',
      mode: suppliedTxHash ? 'CONFIRM_PENDING' : 'SUBMIT',
      settlementId: settlementRecord.id,
      action,
      amount: amountStr,
      currency,
      recipientWallet,
      escrowOrderId: effectiveEscrowOrderId,
      txHash: suppliedTxHash ?? null,
      signedXdr: suppliedSignedXdr ?? null,
    };
  });

  if (plan.kind === 'IDEMPOTENT_REPLAY') {
    const confirmedHash = String(plan.settlement.txHash ?? '');
    return {
      httpStatus: 200,
      rental: plan.rental,
      settlement: plan.settlement,
      idempotent: true,
      retryable: false,
      message: buildConfirmedMessage(plan.action, plan.amount, plan.currency, confirmedHash),
    };
  }

  if (plan.kind === 'NO_DEPOSIT') {
    return {
      httpStatus: 200,
      rental: plan.rental,
      settlement: null,
      idempotent: false,
      retryable: false,
      message: 'Equipment returned successfully. No deposit was held for this rental.',
    };
  }

  // Execute external on-chain settlement / verification outside the DB lock.
  let outcome: EquipmentDepositSettlementOutcome;
  try {
    outcome =
      plan.mode === 'CONFIRM_PENDING' && plan.txHash
        ? await confirmEquipmentDepositSettlementOnChain(plan.txHash)
        : await settleEquipmentDepositOnChain({
            rentalId: input.rentalId,
            action: plan.action,
            amount: plan.amount,
            currency: plan.currency,
            recipientWallet: plan.recipientWallet,
            escrowOrderId: plan.escrowOrderId,
            txHash: plan.txHash,
            signedXdr: plan.signedXdr,
          });
  } catch (err) {
    outcome = {
      status: 'FAILED',
      txHash: plan.txHash ?? undefined,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const confirmedTxHash =
    outcome.status === 'CONFIRMED' && isValidSettlementTxHash(outcome.txHash)
      ? outcome.txHash.trim()
      : null;

  if (confirmedTxHash) {
    const settledAt = new Date();
    const terminalStatus =
      plan.action === 'REFUND' ? DEPOSIT_STATUS.REFUNDED : DEPOSIT_STATUS.FORFEITED;

    const { rental, settlement } = await prisma.$transaction(async (tx) => {
      const updatedSettlement = await tx.equipmentDepositSettlement.update({
        where: { id: plan.settlementId },
        data: {
          status: 'CONFIRMED',
          txHash: confirmedTxHash,
          settledAt,
          errorMessage: null,
        },
      });
      const updatedRental = await tx.equipmentRental.update({
        where: { id: input.rentalId },
        data: {
          status: 'RETURNED',
          depositStatus: terminalStatus,
          depositRefunded: plan.action === 'REFUND',
          depositTxHash: confirmedTxHash,
          depositSettledAt: settledAt,
          depositError: null,
        },
      });
      return { rental: updatedRental, settlement: updatedSettlement };
    });

    logger.info('[EquipmentDeposit] Deposit settlement confirmed', {
      rentalId: input.rentalId,
      settlementId: plan.settlementId,
      action: plan.action,
      amount: plan.amount,
      currency: plan.currency,
      recipientWallet: plan.recipientWallet,
      authorizedBy: input.callerWallet,
      reason: damageReason ?? null,
      txHash: confirmedTxHash,
    });

    return {
      httpStatus: 200,
      rental: rental as unknown as Record<string, unknown>,
      settlement: settlement as unknown as Record<string, unknown>,
      idempotent: false,
      retryable: false,
      message: buildConfirmedMessage(plan.action, plan.amount, plan.currency, confirmedTxHash),
    };
  }

  if (outcome.status === 'PENDING') {
    const pendingTxHash = outcome.txHash ?? plan.txHash ?? null;
    const pendingStatus =
      plan.action === 'REFUND' ? DEPOSIT_STATUS.REFUND_PENDING : DEPOSIT_STATUS.FORFEIT_PENDING;

    const { rental, settlement } = await prisma.$transaction(async (tx) => {
      const updatedSettlement = await tx.equipmentDepositSettlement.update({
        where: { id: plan.settlementId },
        data: {
          status: 'PENDING',
          txHash: pendingTxHash,
          errorMessage: outcome.error ?? null,
        },
      });
      const updatedRental = await tx.equipmentRental.update({
        where: { id: input.rentalId },
        data: {
          status: 'RETURNED',
          depositStatus: pendingStatus,
          depositRefunded: false,
          depositTxHash: pendingTxHash,
          depositSettledAt: null,
          depositError: outcome.error ?? null,
        },
      });
      return { rental: updatedRental, settlement: updatedSettlement };
    });

    logger.info('[EquipmentDeposit] Deposit settlement pending confirmation', {
      rentalId: input.rentalId,
      settlementId: plan.settlementId,
      action: plan.action,
      txHash: pendingTxHash,
    });

    return {
      httpStatus: 202,
      rental: rental as unknown as Record<string, unknown>,
      settlement: settlement as unknown as Record<string, unknown>,
      idempotent: false,
      retryable: true,
      message: buildPendingMessage(plan.action),
      error: outcome.error,
    };
  }

  // FAILED (or CONFIRMED without a valid transaction hash — never claim refunded!)
  const errorMessage =
    outcome.error || 'Deposit settlement could not be confirmed with a valid transaction reference';
  const failedStatus =
    plan.action === 'REFUND' ? DEPOSIT_STATUS.REFUND_FAILED : DEPOSIT_STATUS.FORFEIT_FAILED;

  const { rental, settlement } = await prisma.$transaction(async (tx) => {
    const updatedSettlement = await tx.equipmentDepositSettlement.update({
      where: { id: plan.settlementId },
      data: {
        status: 'FAILED',
        txHash: outcome.txHash ?? plan.txHash ?? null,
        errorMessage,
      },
    });
    const updatedRental = await tx.equipmentRental.update({
      where: { id: input.rentalId },
      data: {
        status: 'RETURNED',
        depositStatus: failedStatus,
        depositRefunded: false,
        depositSettledAt: null,
        depositError: errorMessage,
      },
    });
    return { rental: updatedRental, settlement: updatedSettlement };
  });

  logger.warn('[EquipmentDeposit] Deposit settlement failed', {
    rentalId: input.rentalId,
    settlementId: plan.settlementId,
    action: plan.action,
    authorizedBy: input.callerWallet,
    error: errorMessage,
  });

  return {
    httpStatus: 502,
    rental: rental as unknown as Record<string, unknown>,
    settlement: settlement as unknown as Record<string, unknown>,
    idempotent: false,
    retryable: true,
    message: buildFailedMessage(plan.action),
    error: errorMessage,
  };
}

export async function getRentalDepositSettlements(
  rentalId: string,
  callerWallet: string,
  callerRole?: string
) {
  const rental = await prisma.equipmentRental.findUnique({
    where: { id: rentalId },
    include: {
      listing: true,
      depositSettlements: {
        orderBy: { createdAt: 'desc' },
      },
    },
  });

  if (!rental) {
    throw new ApiError(404, 'Not Found', 'Rental record not found');
  }

  const isParticipant =
    callerRole === 'ADMIN' ||
    normalizeWallet(rental.listing.ownerWallet) === normalizeWallet(callerWallet) ||
    normalizeWallet(rental.renterWallet) === normalizeWallet(callerWallet);

  if (!isParticipant) {
    throw new ApiError(
      403,
      'Forbidden',
      'Only the equipment owner, renter, or an admin can inspect deposit settlements'
    );
  }

  return {
    rentalId: rental.id,
    status: rental.status,
    depositAmount: rental.depositAmount,
    currency: rental.listing.currency,
    depositStatus: rental.depositStatus,
    depositRefunded: rental.depositRefunded,
    depositTxHash: rental.depositTxHash,
    depositSettledAt: rental.depositSettledAt,
    depositDecisionBy: rental.depositDecisionBy,
    depositDecisionReason: rental.depositDecisionReason,
    depositError: rental.depositError,
    settlements: rental.depositSettlements,
  };
}
