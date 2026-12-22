import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventPersister, DependencyMissingError } from './persister.js';
import type {
  CampaignCreatedEvent,
  CampaignInvestedEvent,
  CampaignSettledEvent,
  CampaignClaimedEvent,
  GenericCampaignEvent,
  OrderConfirmedEvent,
  OrderCreatedEvent,
  BasketCreatedEvent,
  BasketDepositEvent,
  BasketFundedEvent,
  BasketWithdrawnEvent,
  BasketClaimedEvent,
} from './types.js';
import { EVENT_SCHEMA_VERSION } from './schema.js';

// ---------------------------------------------------------------------------
// Mock Prisma and logger so tests stay unit-level and don't need a real DB.
// ---------------------------------------------------------------------------
vi.mock('../db/client.js', () => {
  const tx = {
    user: { upsert: vi.fn().mockResolvedValue({}) },
    campaign: {
      upsert: vi.fn().mockResolvedValue({ id: 'camp-uuid' }),
      findUnique: vi.fn().mockResolvedValue({
        id: 'camp-uuid',
        onChainId: '1',
        targetAmount: '10000',
        totalRaised: '5000',
        totalRevenue: '0',
        status: 'FUNDING',
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    investment: {
      upsert: vi.fn().mockResolvedValue({
        id: 'inv-uuid',
        campaignId: 'camp-uuid',
        investorAddress:
          'GINVESTOR0000000000000000000000000000000000000000000000',
        amount: '5000',
        ledger: 200,
        txHash: null,
        createdAt: new Date('2024-06-01T00:00:00Z'),
      }),
    },
    order: {
      upsert: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue({
        id: 'order-uuid',
        onChainId: '10',
        campaignId: 'camp-uuid',
        amount: '500',
      }),
      findFirst: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    dispute: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'dispute-uuid',
          campaignId: 'camp-uuid',
          initiatorAddress: 'GINITIATOR',
          respondentAddress: 'GRESPONDENT',
          status: 'Open',
        },
      ]),
      update: vi.fn().mockResolvedValue({}),
    },
    disputeAuditEntry: { create: vi.fn().mockResolvedValue({}) },
    disputeEvidence: { create: vi.fn().mockResolvedValue({}) },
    basket: {
      upsert: vi.fn().mockResolvedValue({ id: 'basket-uuid' }),
      findUnique: vi.fn().mockResolvedValue({
        id: 'basket-uuid',
        onChainId: '1',
        totalDeposited: '1000',
        status: 'OPEN',
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    basketDeposit: {
      upsert: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue({
        id: 'deposit-uuid',
        basketId: 'basket-uuid',
        depositorAddress: 'GDEPOSITOR',
        amount: '500',
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    transaction: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
    },
    campaignClaim: {
      upsert: vi.fn().mockResolvedValue({}),
    },
  };

  return {
    __tx: tx,
    prisma: {
      transaction: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({}),
      },
      campaign: {
        findUnique: vi.fn().mockResolvedValue({ id: 'camp-uuid' }),
        update: vi.fn().mockResolvedValue({}),
      },
      $transaction: vi
        .fn()
        .mockImplementation((fn: (txArg: typeof tx) => Promise<unknown>) =>
          fn(tx),
        ),
    },
  };
});

vi.mock('../config/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../services/wsServer.js', () => ({
  broadcast: vi.fn(),
  broadcastTo: vi.fn(),
  broadcastToMany: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Shared fixture builders
// ---------------------------------------------------------------------------
const baseEvent = {
  ledger: 200,
  eventIndex: 0,
  timestamp: new Date('2024-06-01T00:00:00Z'),
  rawId: '200-0',
  schemaVersion: EVENT_SCHEMA_VERSION,
};

function makeCampaignCreated(
  overrides?: Partial<CampaignCreatedEvent>,
): CampaignCreatedEvent {
  return {
    ...baseEvent,
    action: 'campaign.created',
    campaignId: '1',
    farmer: 'GFARMER000000000000000000000000000000000000000000000000',
    token: 'GTOKEN000000000000000000000000000000000000000000000000AA',
    targetAmount: '10000',
    deadline: String(Math.floor(Date.now() / 1000) + 86400),
    ...overrides,
  };
}

function makeCampaignInvested(
  overrides?: Partial<CampaignInvestedEvent>,
): CampaignInvestedEvent {
  return {
    ...baseEvent,
    action: 'campaign.invested',
    campaignId: '1',
    investor: 'GINVESTOR0000000000000000000000000000000000000000000000',
    amount: '5000',
    totalRaised: '5000',
    ...overrides,
  };
}

function makeCampaignSettled(
  overrides?: Partial<CampaignSettledEvent>,
): CampaignSettledEvent {
  return {
    ...baseEvent,
    action: 'campaign.settled',
    campaignId: '1',
    totalRevenue: '2000',
    ...overrides,
  };
}

function makeOrderCreated(
  overrides?: Partial<OrderCreatedEvent>,
): OrderCreatedEvent {
  return {
    ...baseEvent,
    action: 'order.created',
    orderId: '10',
    buyer: 'GBUYER000000000000000000000000000000000000000000000000AA',
    campaignId: '1',
    amount: '500',
    ...overrides,
  };
}

function makeOrderConfirmed(
  overrides?: Partial<OrderConfirmedEvent>,
): OrderConfirmedEvent {
  return {
    ...baseEvent,
    action: 'order.confirmed',
    orderId: '10',
    buyer: 'GBUYER000000000000000000000000000000000000000000000000AA',
    campaignId: '1',
    ...overrides,
  };
}

function makeBasketCreated(
  overrides?: Partial<BasketCreatedEvent>,
): BasketCreatedEvent {
  return {
    ...baseEvent,
    action: 'basket.created',
    basketId: '1',
    constituentsCount: 3,
    ...overrides,
  };
}

function makeBasketDeposit(
  overrides?: Partial<BasketDepositEvent>,
): BasketDepositEvent {
  return {
    ...baseEvent,
    action: 'basket.deposit',
    basketId: '1',
    depositor: 'GDEPOSITOR',
    amount: '500',
    ...overrides,
  };
}

function makeBasketFunded(
  overrides?: Partial<BasketFundedEvent>,
): BasketFundedEvent {
  return {
    ...baseEvent,
    action: 'basket.funded',
    basketId: '1',
    totalDeposit: '1500',
    ...overrides,
  };
}

function makeBasketWithdrawn(
  overrides?: Partial<BasketWithdrawnEvent>,
): BasketWithdrawnEvent {
  return {
    ...baseEvent,
    action: 'basket.withdrawn',
    basketId: '1',
    depositor: 'GDEPOSITOR',
    depositAmount: '500',
    ...overrides,
  };
}

function makeBasketClaimed(
  overrides?: Partial<BasketClaimedEvent>,
): BasketClaimedEvent {
  return {
    ...baseEvent,
    action: 'basket.claimed',
    basketId: '1',
    depositor: 'GDEPOSITOR',
    payout: '620',
    ...overrides,
  };
}

function makeGenericCampaign(
  action: GenericCampaignEvent['action'],
  overrides?: Partial<GenericCampaignEvent>,
): GenericCampaignEvent {
  return {
    ...baseEvent,
    action,
    campaignId: '1',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('EventPersister', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('idempotency / deduplication', () => {
    it('skips an event that already has a transaction record', async () => {
      const { prisma } = await import('../db/client.js');
      const logger = (await import('../config/logger.js')).default;
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce({
        id: 'tx-1',
      } as never);

      await EventPersister.persist(makeCampaignCreated());

      // $transaction should never be called when the event is a duplicate.
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
        'EventPersister: skipping duplicate',
        expect.objectContaining({ stage: 'persist.preflight' }),
      );
    });

    it('processes an event that has not been seen before', async () => {
      const { prisma } = await import('../db/client.js');
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce(null);

      await EventPersister.persist(makeCampaignCreated());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('is safe to call persist twice for the same ledger+eventIndex', async () => {
      const { prisma } = await import('../db/client.js');
      // First call: not seen.
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce(null);
      // Second call: already persisted.
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce({
        id: 'tx-1',
      } as never);

      const event = makeCampaignCreated();
      await EventPersister.persist(event);
      await EventPersister.persist(event);

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('skips writes when duplicate is discovered inside transaction scope', async () => {
      const { prisma } = await import('../db/client.js');
      const logger = (await import('../config/logger.js')).default;
      // Preflight sees no duplicate.
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) => {
          await fn({
            user: { upsert: vi.fn().mockResolvedValue({}) },
            campaign: {
              findUnique: vi.fn().mockResolvedValue({ id: 'camp-uuid' }),
            },
            order: { upsert: vi.fn().mockResolvedValue({}) },
            transaction: {
              findUnique: vi.fn().mockResolvedValue({ id: 'tx-inside' }),
              create: vi.fn().mockResolvedValue({}),
            },
          });
        },
      );

      await EventPersister.persist(makeOrderCreated());

      expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
        'EventPersister: skipping duplicate',
        expect.objectContaining({ stage: 'persist.tx' }),
      );
      expect(prisma.transaction.create).not.toHaveBeenCalled();
    });
  });

  describe('campaign.created', () => {
    it('persists a campaign.created event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeCampaignCreated());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('handles unix-timestamp deadline', async () => {
      await expect(
        EventPersister.persist(makeCampaignCreated({ deadline: '1700000000' })),
      ).resolves.not.toThrow();
    });

    it('handles ISO string deadline', async () => {
      await expect(
        EventPersister.persist(
          makeCampaignCreated({ deadline: '2030-01-01T00:00:00.000Z' }),
        ),
      ).resolves.not.toThrow();
    });
  });

  describe('campaign.invested', () => {
    it('persists a campaign.invested event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeCampaignInvested());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('warns and skips when campaign is unknown', async () => {
      const logger = (await import('../config/logger.js')).default;
      const { prisma } = await import('../db/client.js');

      // Simulate the inner tx.campaign.findUnique returning null.
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) => {
          await fn({
            user: { upsert: vi.fn().mockResolvedValue({}) },
            campaign: { findUnique: vi.fn().mockResolvedValue(null) },
            transaction: {
              findUnique: vi.fn().mockResolvedValue(null),
              create: vi.fn().mockResolvedValue({}),
            },
          });
        },
      );

      await EventPersister.persist(
        makeCampaignInvested({ campaignId: 'unknown' }),
      );

      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        'EventPersister: investment for unknown campaign',
        expect.objectContaining({ campaignId: 'unknown' }),
      );
    });
  });

  describe('campaign.settled', () => {
    it('persists a campaign.settled event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeCampaignSettled());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe('order.created', () => {
    it('persists an order.created event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeOrderCreated());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('replaces a matching intent placeholder with authoritative chain data', async () => {
      const { prisma } = await import('../db/client.js');
      const updatePlaceholder = vi.fn().mockResolvedValue({});
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) =>
          fn({
            user: { upsert: vi.fn().mockResolvedValue({}) },
            campaign: {
              findUnique: vi.fn().mockResolvedValue({
                id: 'camp-uuid',
                farmerAddress: 'GFARMER',
              }),
            },
            transaction: {
              findUnique: vi.fn().mockResolvedValue(null),
              findFirst: vi.fn().mockResolvedValue({
                payload: { intentId: 'intent:known' },
              }),
              create: vi.fn().mockResolvedValue({}),
            },
            order: {
              findUnique: vi.fn(({ where }: { where: { onChainId: string } }) =>
                Promise.resolve(
                  where.onChainId === 'intent:known'
                    ? { id: 'placeholder-id', onChainId: 'intent:known' }
                    : null,
                ),
              ),
              update: updatePlaceholder,
              upsert: vi.fn().mockResolvedValue({}),
              delete: vi.fn(),
            },
          }),
      );

      await EventPersister.persist(
        makeOrderCreated({ txHash: 'order-tx-hash', ledger: 205 }),
      );

      expect(updatePlaceholder).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'placeholder-id' },
          data: expect.objectContaining({
            onChainId: '10',
            txHash: 'order-tx-hash',
            ledger: 205,
            amount: '500',
            status: 'PENDING',
          }),
        }),
      );
    });

    it('inserts indexed orders when no intent placeholder exists', async () => {
      const { prisma } = await import('../db/client.js');
      await EventPersister.persist(
        makeOrderCreated({ orderId: '11', txHash: 'backfill-hash' }),
      );

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('does not regress an indexed order status when its create event is replayed', async () => {
      const { prisma } = await import('../db/client.js');
      const upsertOrder = vi.fn().mockResolvedValue({});
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) =>
          fn({
            user: { upsert: vi.fn().mockResolvedValue({}) },
            campaign: {
              findUnique: vi.fn().mockResolvedValue({
                id: 'camp-uuid',
                farmerAddress: 'GFARMER',
              }),
            },
            transaction: {
              findUnique: vi.fn().mockResolvedValue(null),
              findFirst: vi.fn().mockResolvedValue(null),
              create: vi.fn().mockResolvedValue({}),
            },
            order: {
              findUnique: vi.fn().mockResolvedValue({
                id: 'order-id',
                onChainId: '10',
                status: 'CONFIRMED',
              }),
              upsert: upsertOrder,
            },
          }),
      );

      await EventPersister.persist(makeOrderCreated());

      expect(upsertOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.not.objectContaining({ status: expect.anything() }),
        }),
      );
    });

    it('skips replayed order.created events without a second order write', async () => {
      const { prisma } = await import('../db/client.js');
      vi.mocked(prisma.transaction.findUnique)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'indexed-event' } as never);

      const event = makeOrderCreated({ txHash: 'replay-hash' });
      await EventPersister.persist(event);
      await EventPersister.persist(event);

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe('event-derived transaction status (issue #1369)', () => {
    function capturingTx(create: ReturnType<typeof vi.fn>) {
      return {
        user: { upsert: vi.fn().mockResolvedValue({}) },
        campaign: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'camp-uuid',
            farmerAddress:
              'GFARMER000000000000000000000000000000000000000000000000',
          }),
        },
        order: { upsert: vi.fn().mockResolvedValue({}) },
        transaction: {
          findUnique: vi.fn().mockResolvedValue(null),
          create,
        },
      };
    }

    it('creates transaction rows with status indexed', async () => {
      const { prisma } = await import('../db/client.js');
      const create = vi.fn().mockResolvedValue({});
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) => {
          await fn(capturingTx(create));
        },
      );

      await EventPersister.persist(makeOrderCreated());

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'indexed',
            eventType: 'order.created',
          }),
        }),
      );
    });

    it('replayed order.created does not create a second transaction row', async () => {
      const { prisma } = await import('../db/client.js');
      const create = vi.fn().mockResolvedValue({});
      vi.mocked(prisma.transaction.findUnique)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'tx-1' } as never);
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) => {
          await fn(capturingTx(create));
        },
      );

      const event = makeOrderCreated();
      await EventPersister.persist(event);
      await EventPersister.persist(event);

      expect(create).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('order.confirmed', () => {
    it('persists an order.confirmed event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeOrderConfirmed());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe('basket.created', () => {
    it('persists a basket.created event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeBasketCreated());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe('basket.deposit', () => {
    it('persists a basket.deposit event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeBasketDeposit());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });

    it('warns and skips when basket is unknown', async () => {
      const logger = (await import('../config/logger.js')).default;
      const { prisma } = await import('../db/client.js');

      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) => {
          await fn({
            user: { upsert: vi.fn().mockResolvedValue({}) },
            basket: { findUnique: vi.fn().mockResolvedValue(null) },
            transaction: {
              findUnique: vi.fn().mockResolvedValue(null),
              create: vi.fn().mockResolvedValue({}),
            },
          });
        },
      );

      await EventPersister.persist(makeBasketDeposit({ basketId: 'unknown' }));

      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        'EventPersister: deposit for unknown basket',
        expect.objectContaining({ basketId: 'unknown' }),
      );
    });
  });

  describe('basket.funded', () => {
    it('persists a basket.funded event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeBasketFunded());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe('basket.withdrawn', () => {
    it('persists a basket.withdrawn event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeBasketWithdrawn());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe('basket.claimed', () => {
    it('persists a basket.claimed event', async () => {
      const { prisma } = await import('../db/client.js');

      await EventPersister.persist(makeBasketClaimed());

      expect(prisma.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe('dispute post-commit broadcasts', () => {
    it.each([
      [
        'dispute.resolved',
        {
          disputeId: 'dispute-uuid',
          resolutionOutcome: 'resolved_for_buyer',
          resolutionNotes: 'notes',
        },
        'dispute.resolved',
      ],
      [
        'dispute.dismissed',
        {
          disputeId: 'dispute-uuid',
          dismissalReason: 'frivolous',
        },
        'dispute.dismissed',
      ],
    ])('scopes %s broadcasts to initiator and respondent', async (_action, details, topic) => {
      const { broadcastToMany } =
        await import('../services/wsServer.js');

      await EventPersister.persist({
        ...baseEvent,
        action: _action,
        ...details,
      } as never);

      expect(vi.mocked(broadcastToMany)).toHaveBeenCalledWith(
        ['GINITIATOR', 'GRESPONDENT'],
        topic,
        expect.any(Object),
      );
    });
  });

  describe('generic campaign lifecycle events', () => {
    const statusActions: GenericCampaignEvent['action'][] = [
      'campaign.produce',
      'campaign.harvest',
      'campaign.failed',
      'campaign.disputed',
    ];

    for (const action of statusActions) {
      it(`persists ${action} via $transaction`, async () => {
        const { prisma } = await import('../db/client.js');

        await EventPersister.persist(makeGenericCampaign(action));

        expect(prisma.$transaction).toHaveBeenCalledOnce();
      });
    }

    const rawActions: GenericCampaignEvent['action'][] = [
      'campaign.refunded',
      'campaign.tranche',
    ];

    for (const action of rawActions) {
      it(`persists ${action} via recordTransaction`, async () => {
        const { prisma } = await import('../db/client.js');

        await EventPersister.persist(makeGenericCampaign(action));

        expect(prisma.transaction.create).toHaveBeenCalledOnce();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });
    }
  });

  describe('campaign.claimed (Issue #1343)', () => {
    const INVESTOR = 'GINVESTOR0000000000000000000000000000000000000000000000';
    function makeClaim(
      overrides: Partial<CampaignClaimedEvent> = {},
    ): CampaignClaimedEvent {
      return {
        ...baseEvent,
        action: 'campaign.claimed',
        campaignId: '1',
        investor: INVESTOR,
        payout: '170141183460469231731687303715884105727', // i128::MAX
        txHash: 'f'.repeat(64),
        ...overrides,
      };
    }

    it('persists the investor and exact payout keyed by campaign/investor', async () => {
      const mod = (await import('../db/client.js')) as unknown as {
        __tx: Record<string, Record<string, ReturnType<typeof vi.fn>>>;
      };
      const tx = mod.__tx;

      await EventPersister.persist(makeClaim());

      expect(tx.campaignClaim.upsert).toHaveBeenCalledWith({
        where: {
          campaignId_investorAddress: {
            campaignId: 'camp-uuid',
            investorAddress: INVESTOR,
          },
        },
        create: expect.objectContaining({
          campaignId: 'camp-uuid',
          investorAddress: INVESTOR,
          payoutAmount: '170141183460469231731687303715884105727',
          ledger: 200,
          eventIndex: 0,
        }),
        update: expect.objectContaining({
          payoutAmount: '170141183460469231731687303715884105727',
        }),
      });
      expect(tx.transaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          campaignId: 'camp-uuid',
          walletAddress: INVESTOR,
          eventType: 'campaign.claimed',
        }),
      });
    });

    it('throws a retryable DependencyMissingError when the campaign is unknown', async () => {
      const mod = (await import('../db/client.js')) as unknown as {
        __tx: Record<string, Record<string, ReturnType<typeof vi.fn>>>;
      };
      mod.__tx.campaign.findUnique.mockResolvedValueOnce(null);

      await expect(EventPersister.persist(makeClaim())).rejects.toBeInstanceOf(
        DependencyMissingError,
      );
      expect(mod.__tx.campaignClaim.upsert).not.toHaveBeenCalled();
    });

    it('rejects a non-integer payout instead of persisting it', async () => {
      const mod = (await import('../db/client.js')) as unknown as {
        __tx: Record<string, Record<string, ReturnType<typeof vi.fn>>>;
      };
      await expect(
        EventPersister.persist(makeClaim({ payout: '12.5' })),
      ).rejects.toThrow(/not a non-negative integer/);
      expect(mod.__tx.campaignClaim.upsert).not.toHaveBeenCalled();
    });
  });

  describe('unknown action (fallback)', () => {
    it('records the raw transaction without touching domain models', async () => {
      const { prisma } = await import('../db/client.js');

      // Use an action that falls through to the default branch.
      const event = {
        ...baseEvent,
        action: 'campaign.unknown' as never,
        campaignId: '1',
      };

      await EventPersister.persist(event);

      // Falls through to recordTransaction — uses prisma.transaction.create directly.
      expect(prisma.transaction.create).toHaveBeenCalledOnce();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('error resilience', () => {
    it('propagates DB errors so the caller can handle them', async () => {
      const { prisma } = await import('../db/client.js');
      vi.mocked(prisma.$transaction).mockRejectedValueOnce(
        new Error('DB connection lost'),
      );

      await expect(
        EventPersister.persist(makeCampaignCreated()),
      ).rejects.toThrow('DB connection lost');
    });
  });

  // Issue #1066: every broadcasting handler must capture its payload inside
  // the transaction and emit only after prisma.$transaction resolves, so a
  // rolled-back write never emits an event.
  describe('post-commit broadcast ordering (issue #1066)', () => {
    function buildTx(): Record<string, any> {
      return {
        user: { upsert: vi.fn().mockResolvedValue({}) },
        campaign: {
          upsert: vi.fn().mockResolvedValue({ id: 'camp-uuid' }),
          findUnique: vi.fn().mockResolvedValue({
            id: 'camp-uuid',
            onChainId: '1',
            targetAmount: '10000',
            totalRaised: '5000',
            totalRevenue: '0',
            status: 'FUNDING',
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        investment: {
          upsert: vi.fn().mockResolvedValue({
            id: 'inv-uuid',
            investorAddress:
              'GINVESTOR0000000000000000000000000000000000000000000000',
            amount: '5000',
            ledger: 200,
            txHash: null,
            createdAt: new Date('2024-06-01T00:00:00Z'),
          }),
        },
        order: {
          upsert: vi.fn().mockResolvedValue({}),
          findUnique: vi.fn().mockResolvedValue({
            id: 'order-uuid',
            onChainId: '10',
            campaignId: 'camp-uuid',
            amount: '500',
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        dispute: {
          upsert: vi.fn().mockResolvedValue({ id: 'dispute-uuid' }),
          findMany: vi
            .fn()
            .mockResolvedValue([
              { id: 'dispute-uuid', campaignId: 'camp-uuid', status: 'Open' },
            ]),
          update: vi.fn().mockResolvedValue({}),
        },
        disputeAuditEntry: { create: vi.fn().mockResolvedValue({}) },
        disputeEvidence: { create: vi.fn().mockResolvedValue({}) },
        basket: {
          upsert: vi.fn().mockResolvedValue({ id: 'basket-uuid' }),
          findUnique: vi.fn().mockResolvedValue({
            id: 'basket-uuid',
            onChainId: '1',
            totalDeposited: '1000',
            status: 'OPEN',
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        basketDeposit: {
          upsert: vi.fn().mockResolvedValue({}),
          findUnique: vi.fn().mockResolvedValue({
            id: 'deposit-uuid',
            basketId: 'basket-uuid',
            depositorAddress: 'GDEPOSITOR',
            amount: '500',
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        transaction: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({}),
        },
      };
    }

    /** $transaction mock that runs the handler writes and then fails to commit. */
    async function runAgainstRollback(
      run: () => Promise<unknown>,
    ): Promise<void> {
      const { prisma } = await import('../db/client.js');
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) => {
          await fn(buildTx());
          throw new Error('simulated commit failure');
        },
      );

      await expect(run()).rejects.toThrow('simulated commit failure');
    }

    it.each([
      [
        'campaign.invested',
        () => EventPersister.persist(makeCampaignInvested()),
      ],
      ['campaign.settled', () => EventPersister.persist(makeCampaignSettled())],
      ['order.created', () => EventPersister.persist(makeOrderCreated())],
      ['order.confirmed', () => EventPersister.persist(makeOrderConfirmed())],
      [
        'dispute.opened',
        () =>
          EventPersister.persist({
            ...baseEvent,
            action: 'dispute.opened',
            campaignId: '1',
            initiatorAddress:
              'GINITIATOR000000000000000000000000000000000000000000',
            respondentAddress:
              'GRESPONDENT00000000000000000000000000000000000000000',
            orderId: '10',
          } as never),
      ],
      [
        'dispute.evidence_submitted',
        () =>
          EventPersister.persist({
            ...baseEvent,
            action: 'dispute.evidence_submitted',
            disputeId: 'dispute-uuid',
            submitterAddress:
              'GSUBMITTER000000000000000000000000000000000000000000',
            evidenceUrl: 'https://example.com/evidence',
            evidenceHash: 'hash-1',
          } as never),
      ],
      [
        'dispute.resolved',
        () =>
          EventPersister.persist({
            ...baseEvent,
            action: 'dispute.resolved',
            disputeId: 'dispute-uuid',
            resolutionOutcome: 'resolved_for_buyer',
            resolutionNotes: 'notes',
          } as never),
      ],
      [
        'dispute.dismissed',
        () =>
          EventPersister.persist({
            ...baseEvent,
            action: 'dispute.dismissed',
            disputeId: 'dispute-uuid',
            dismissalReason: 'frivolous',
          } as never),
      ],
      ['basket.deposit', () => EventPersister.persist(makeBasketDeposit())],
      ['basket.funded', () => EventPersister.persist(makeBasketFunded())],
      ['basket.withdrawn', () => EventPersister.persist(makeBasketWithdrawn())],
      ['basket.claimed', () => EventPersister.persist(makeBasketClaimed())],
    ])(
      'emits zero events when the %s transaction rolls back',
      async (_action, run) => {
        const { broadcast } = await import('../services/wsServer.js');

        await runAgainstRollback(run);

        expect(vi.mocked(broadcast)).not.toHaveBeenCalled();
      },
    );

    it('emits the captured payloads after the transaction commits', async () => {
      const { prisma } = await import('../db/client.js');
      const { broadcast } = await import('../services/wsServer.js');
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) => fn(buildTx()),
      );

      await EventPersister.persist(makeOrderCreated());

      expect(broadcast).toHaveBeenCalledOnce();
      expect(broadcast).toHaveBeenCalledWith(
        'order.created',
        expect.objectContaining({
          orderId: '10',
          campaignId: 'camp-uuid',
          buyerAddress:
            'GBUYER000000000000000000000000000000000000000000000000AA',
          status: 'PENDING',
        }),
      );
    });

    it('emits nothing for a duplicate event that skips inside the transaction', async () => {
      const { prisma } = await import('../db/client.js');
      const { broadcast } = await import('../services/wsServer.js');
      const tx = buildTx();
      tx.transaction.findUnique = vi
        .fn()
        .mockResolvedValue({ id: 'tx-inside' });
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (txArg: any) => Promise<unknown>) => fn(tx),
      );

      await EventPersister.persist(makeCampaignInvested());

      expect(broadcast).not.toHaveBeenCalled();
    });
  });

  // Issue #1067: events whose parent campaign has not been indexed yet must
  // fail retryably instead of being logged and silently consumed.
  describe('missing parent dependencies (issue #1067)', () => {
    function missingCampaignTx(): Record<string, unknown> {
      return {
        user: { upsert: vi.fn().mockResolvedValue({}) },
        campaign: { findUnique: vi.fn().mockResolvedValue(null) },
        investment: { upsert: vi.fn() },
        transaction: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({}),
        },
      };
    }

    it.each([
      [
        'campaign.invested',
        () => EventPersister.persist(makeCampaignInvested()),
      ],
      ['campaign.settled', () => EventPersister.persist(makeCampaignSettled())],
      ['order.created', () => EventPersister.persist(makeOrderCreated())],
    ])(
      'rejects %s with a retryable DependencyMissingError for an unknown campaign',
      async (_action, run) => {
        const { prisma } = await import('../db/client.js');
        vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce(null);
        vi.mocked(prisma.$transaction).mockImplementationOnce(
          async (fn: (tx: any) => Promise<unknown>) => fn(missingCampaignTx()),
        );

        await expect(run()).rejects.toMatchObject({
          name: 'DependencyMissingError',
          dependency: 'campaign',
          dependencyOnChainId: '1',
        });
      },
    );

    it('rolls back all writes for an investment whose campaign is missing', async () => {
      const { prisma } = await import('../db/client.js');
      const txInvestmentUpsert = vi.fn().mockResolvedValue({});
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) =>
          fn({
            user: { upsert: vi.fn().mockResolvedValue({}) },
            campaign: { findUnique: vi.fn().mockResolvedValue(null) },
            investment: { upsert: txInvestmentUpsert },
            transaction: {
              findUnique: vi.fn().mockResolvedValue(null),
              create: vi.fn().mockResolvedValue({}),
            },
          }),
      );

      await expect(
        EventPersister.persist(makeCampaignInvested()),
      ).rejects.toBeInstanceOf(DependencyMissingError);
      expect(txInvestmentUpsert).not.toHaveBeenCalled();
    });
  });

  // Issue #1068: campaigns become FUNDED when totalRaised reaches or exceeds
  // the target (contract allows overfunding), compared as BigInt i128 strings.
  describe('campaign funded boundaries (issue #1068)', () => {
    async function persistInvestmentWithTotals(
      totalRaised: string,
      targetAmount: string,
    ): Promise<unknown> {
      const { prisma } = await import('../db/client.js');
      const txCampaignUpdate = vi.fn().mockResolvedValue({});
      vi.mocked(prisma.transaction.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (fn: (tx: any) => Promise<unknown>) =>
          fn({
            user: { upsert: vi.fn().mockResolvedValue({}) },
            campaign: {
              findUnique: vi.fn().mockResolvedValue({
                id: 'camp-uuid',
                onChainId: '1',
                targetAmount,
                totalRaised: '0',
                totalRevenue: '0',
                status: 'FUNDING',
              }),
              update: txCampaignUpdate,
            },
            investment: { upsert: vi.fn().mockResolvedValue({}) },
            transaction: {
              findUnique: vi.fn().mockResolvedValue(null),
              create: vi.fn().mockResolvedValue({}),
            },
          }),
      );

      await EventPersister.persist(makeCampaignInvested({ totalRaised }));

      const call = txCampaignUpdate.mock.calls[0]?.[0] as
        { data: { status?: string } } | undefined;
      return call?.data?.status;
    }

    it('keeps the campaign FUNDING when totalRaised is below the target', async () => {
      const status = await persistInvestmentWithTotals('9999', '10000');
      expect(status).toBeUndefined();
    });

    it('marks the campaign FUNDED when totalRaised exactly equals the target', async () => {
      const status = await persistInvestmentWithTotals('10000', '10000');
      expect(status).toBe('FUNDED');
    });

    it('marks an overfunded campaign FUNDED when totalRaised exceeds the target', async () => {
      const status = await persistInvestmentWithTotals('10001', '10000');
      expect(status).toBe('FUNDED');
    });

    it('compares i128 totals without Number precision loss', async () => {
      // 2^53 + 1 is not representable as a JS number; a Number comparison
      // would collapse it to 2^53 and flip this boundary incorrectly.
      const precisionTarget = '9007199254740993';
      const status = await persistInvestmentWithTotals(
        '9007199254740992',
        precisionTarget,
      );
      expect(status).toBeUndefined();

      const funded = await persistInvestmentWithTotals(
        '9007199254740993',
        precisionTarget,
      );
      expect(funded).toBe('FUNDED');
    });
  });
});
