import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prisma } from '../db/client.js';
import request from 'supertest';
import express from 'express';
import conversationRoutes, {
  MESSAGE_CONTENT_MAX_LENGTH,
  SendMessageSchema,
  EditMessageSchema,
} from './conversations.js';
import { verifySession } from '../services/walletAuthService.js';

vi.mock('../services/walletAuthService.js');
vi.mock('../db/client.js', () => ({
  prisma: {
    conversation: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    message: {
      findUnique: vi.fn(),
      create: vi.fn(),
      findMany: vi.fn(),
    },
    conversationReadState: {
      upsert: vi.fn(),
    },
    blockedUser: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    messageReport: {
      create: vi.fn(),
    },
    conversationArchive: {
      upsert: vi.fn(),
    },
  },
  connectDB: vi.fn(),
}));

const app = express();
app.use(express.json());
app.use('/api/v1', conversationRoutes);

const mockToken = 'valid-session-token';
const mockWalletA =
  'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const mockWalletB =
  'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const mockConversationId = '11111111-1111-4111-8111-111111111111';
const mockMessageId = '22222222-2222-4222-8222-222222222222';
const mockCampaignId = '33333333-3333-4333-8333-333333333333';

describe('POST /api/v1/conversations/:id/messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (verifySession as any).mockResolvedValue({
      walletAddress: mockWalletA,
      sessionToken: mockToken,
    });
  });

  it('should reject message when sender is blocked', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress: mockWalletA.toLowerCase(),
      farmerAddress: mockWalletB.toLowerCase(),
      campaignId: mockCampaignId,
    });

    (prisma.blockedUser.findUnique as any).mockResolvedValue({
      id: 'block-123',
      conversationId: mockConversationId,
      blockerAddress: mockWalletB.toLowerCase(),
      blockedAddress: mockWalletA.toLowerCase(),
    });

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/messages`)
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ content: 'Test message' });

    expect(response.status).toBe(403);
    expect(response.body.title).toBe('Forbidden');
  });

  it('should reject message from non-participant', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress:
        'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
      farmerAddress:
        'GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
      campaignId: mockCampaignId,
    });

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/messages`)
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ content: 'Test message' });

    expect(response.status).toBe(403);
    expect(response.body.title).toBe('Forbidden');
  });

  it('should reject message content over the maximum allowed length', async () => {
    const oversizedContent = 'x'.repeat(MESSAGE_CONTENT_MAX_LENGTH + 1);

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/messages`)
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ content: oversizedContent });

    expect(response.status).toBe(400);
  });

  // Runs last: exhausts the shared per-wallet message rate limiter, which
  // would otherwise mask the assertions in the tests above with 429s.
  it('should reject message with rate limit exceeded', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress: mockWalletA.toLowerCase(),
      farmerAddress: mockWalletB.toLowerCase(),
      campaignId: mockCampaignId,
    });

    (prisma.blockedUser.findUnique as any).mockResolvedValue(null);

    // Send max requests to trigger rate limit
    for (let i = 0; i < 30; i++) {
      await request(app)
        .post(`/api/v1/conversations/${mockConversationId}/messages`)
        .set('Authorization', `Bearer ${mockToken}`)
        .send({ content: `Message ${i}` });
    }

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/messages`)
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ content: 'Over limit' });

    expect(response.status).toBe(429);
  });
});

describe('POST /api/v1/conversations/:id/block', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (verifySession as any).mockResolvedValue({
      walletAddress: mockWalletA,
      sessionToken: mockToken,
    });
  });

  it('should block a user in a conversation', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress: mockWalletA.toLowerCase(),
      farmerAddress: mockWalletB.toLowerCase(),
      campaignId: mockCampaignId,
    });

    (prisma.blockedUser.upsert as any).mockResolvedValue({
      id: 'block-123',
      conversationId: mockConversationId,
      blockerAddress: mockWalletA.toLowerCase(),
      blockedAddress: mockWalletB.toLowerCase(),
    });

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/block`)
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ blockedAddress: mockWalletB });

    expect(response.status).toBe(201);
    expect(response.body.blockerAddress).toBe(mockWalletA.toLowerCase());
  });

  it('should reject block attempt from non-participant', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress:
        'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
      farmerAddress:
        'GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
      campaignId: mockCampaignId,
    });

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/block`)
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ blockedAddress: mockWalletB });

    expect(response.status).toBe(403);
  });
});

describe('POST /api/v1/conversations/:id/messages/:messageId/report', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (verifySession as any).mockResolvedValue({
      walletAddress: mockWalletA,
      sessionToken: mockToken,
    });
  });

  it('should report a message', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress: mockWalletA.toLowerCase(),
      farmerAddress: mockWalletB.toLowerCase(),
      campaignId: mockCampaignId,
    });

    (prisma.message.findUnique as any).mockResolvedValue({
      id: mockMessageId,
      conversationId: mockConversationId,
      senderAddress: mockWalletB.toLowerCase(),
      content: 'Offensive content',
      createdAt: new Date(),
    });

    (prisma.messageReport.create as any).mockResolvedValue({
      id: 'report-123',
      messageId: mockMessageId,
      reporterAddress: mockWalletA.toLowerCase(),
      reason: 'Abusive language',
    });

    const response = await request(app)
      .post(
        `/api/v1/conversations/${mockConversationId}/messages/${mockMessageId}/report`,
      )
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ reason: 'Abusive language' });

    expect(response.status).toBe(201);
    expect(response.body.reason).toBe('Abusive language');
  });

  it('should reject report from non-participant', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress:
        'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
      farmerAddress:
        'GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
      campaignId: mockCampaignId,
    });

    const response = await request(app)
      .post(
        `/api/v1/conversations/${mockConversationId}/messages/${mockMessageId}/report`,
      )
      .set('Authorization', `Bearer ${mockToken}`)
      .send({ reason: 'Abusive language' });

    expect(response.status).toBe(403);
  });
});

describe('Message content length boundary', () => {
  const atLimit = 'x'.repeat(MESSAGE_CONTENT_MAX_LENGTH);
  const justUnderLimit = 'x'.repeat(MESSAGE_CONTENT_MAX_LENGTH - 1);
  const overLimit = 'x'.repeat(MESSAGE_CONTENT_MAX_LENGTH + 1);

  describe('SendMessageSchema', () => {
    it('accepts content at the maximum allowed length', () => {
      expect(SendMessageSchema.safeParse({ content: atLimit }).success).toBe(
        true,
      );
    });

    it('accepts content one character under the limit', () => {
      expect(
        SendMessageSchema.safeParse({ content: justUnderLimit }).success,
      ).toBe(true);
    });

    it('rejects content one character over the limit', () => {
      expect(SendMessageSchema.safeParse({ content: overLimit }).success).toBe(
        false,
      );
    });

    it('rejects empty content', () => {
      expect(SendMessageSchema.safeParse({ content: '' }).success).toBe(false);
    });
  });

  describe('EditMessageSchema', () => {
    it('accepts content at the maximum allowed length', () => {
      expect(EditMessageSchema.safeParse({ content: atLimit }).success).toBe(
        true,
      );
    });

    it('accepts content one character under the limit', () => {
      expect(
        EditMessageSchema.safeParse({ content: justUnderLimit }).success,
      ).toBe(true);
    });

    it('rejects content one character over the limit', () => {
      expect(EditMessageSchema.safeParse({ content: overLimit }).success).toBe(
        false,
      );
    });

    it('rejects empty content', () => {
      expect(EditMessageSchema.safeParse({ content: '' }).success).toBe(false);
    });
  });

  describe('conversation pagination and read state', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      (verifySession as any).mockResolvedValue({
        walletAddress: mockWalletA,
        sessionToken: mockToken,
      });
    });

    it('rejects an unknown message-history cursor', async () => {
      (prisma.conversation.findUnique as any).mockResolvedValue({
        id: mockConversationId,
        investorAddress: mockWalletA,
        farmerAddress: mockWalletB,
      });
      (prisma.message.findUnique as any).mockResolvedValue(null);

      const response = await request(app)
        .get(
          `/api/v1/conversations/${mockConversationId}/messages?cursor=${mockMessageId}`,
        )
        .set('Authorization', `Bearer ${mockToken}`);

      expect(response.status).toBe(400);
      expect(response.body.title).toBe('Invalid Cursor');
    });

    it('uses deterministic timestamp-and-id keyset pagination', async () => {
      const cursorTime = new Date('2026-01-01T00:00:00.000Z');
      (prisma.conversation.findUnique as any).mockResolvedValue({
        id: mockConversationId,
        investorAddress: mockWalletA,
        farmerAddress: mockWalletB,
      });
      (prisma.message.findUnique as any).mockResolvedValue({
        id: mockMessageId,
        conversationId: mockConversationId,
        createdAt: cursorTime,
      });
      (prisma.message.findMany as any).mockResolvedValue([]);

      await request(app)
        .get(
          `/api/v1/conversations/${mockConversationId}/messages?cursor=${mockMessageId}`,
        )
        .set('Authorization', `Bearer ${mockToken}`);

      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          where: expect.objectContaining({
            AND: [
              {
                OR: [
                  { createdAt: { lt: cursorTime } },
                  { createdAt: cursorTime, id: { lt: mockMessageId } },
                ],
              },
            ],
          }),
        }),
      );
    });

    it('persists read state without updating the conversation timestamp', async () => {
      (prisma.conversation.findUnique as any).mockResolvedValue({
        id: mockConversationId,
        investorAddress: mockWalletA,
        farmerAddress: mockWalletB,
      });
      (prisma.conversationReadState.upsert as any).mockResolvedValue({
        id: 'read-state',
        conversationId: mockConversationId,
        participantAddress: mockWalletA.toLowerCase(),
        lastReadMessageId: null,
        lastReadAt: '2026-01-01T00:00:00.000Z',
      });

      const response = await request(app)
        .post(`/api/v1/conversations/${mockConversationId}/read`)
        .set('Authorization', `Bearer ${mockToken}`)
        .send({});

      expect(response.status).toBe(200);
      expect(prisma.conversation.update).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/v1/conversations/:id/archive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (verifySession as any).mockResolvedValue({
      walletAddress: mockWalletA,
      sessionToken: mockToken,
    });
  });

  it('archives for the calling wallet only (lowercased) and returns 204', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress: mockWalletA.toLowerCase(),
      farmerAddress: mockWalletB.toLowerCase(),
      campaignId: mockCampaignId,
    });
    (prisma.conversationArchive.upsert as any).mockResolvedValue({});

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/archive`)
      .set('Authorization', `Bearer ${mockToken}`);

    expect(response.status).toBe(204);
    const arg = (prisma.conversationArchive.upsert as any).mock.calls[0][0];
    expect(arg.create).toEqual({
      conversationId: mockConversationId,
      walletAddress: mockWalletA.toLowerCase(),
    });
  });

  it('rejects a non-participant and stores nothing', async () => {
    (prisma.conversation.findUnique as any).mockResolvedValue({
      id: mockConversationId,
      investorAddress: 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
      farmerAddress: 'GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
      campaignId: mockCampaignId,
    });

    const response = await request(app)
      .post(`/api/v1/conversations/${mockConversationId}/archive`)
      .set('Authorization', `Bearer ${mockToken}`);

    expect(response.status).toBe(403);
    expect(prisma.conversationArchive.upsert).not.toHaveBeenCalled();
  });

  it('hides an archived conversation from the list until a newer message arrives', async () => {
    (prisma.message as any).count = vi.fn().mockResolvedValue(0);
    (prisma.conversation as any).findMany = vi.fn().mockResolvedValue([
      {
        id: mockConversationId,
        campaignId: mockCampaignId,
        investorAddress: mockWalletA.toLowerCase(),
        farmerAddress: mockWalletB.toLowerCase(),
        isArchived: false,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-02T00:00:00Z'),
        archives: [{ archivedAt: new Date('2026-12-03T00:00:00Z') }],
        readStates: [],
        messages: [{ id: mockMessageId, createdAt: new Date('2026-12-02T00:00:00Z') }],
      },
    ]);

    const response = await request(app)
      .get('/api/v1/conversations')
      .set('Authorization', `Bearer ${mockToken}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual([]);
  });
});