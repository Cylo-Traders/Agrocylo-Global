import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { prisma } from '../db/client.js';
import conversationRoutes from './conversations.js';
import { verifySession } from '../services/walletAuthService.js';

// Issue #1594: the inbox needs each participant's own unread count, derived
// from that participant's ConversationReadState (#1557).

vi.mock('../services/walletAuthService.js');
vi.mock('../db/client.js', () => ({
  prisma: {
    conversation: { findMany: vi.fn() },
    message: { count: vi.fn() },
  },
  connectDB: vi.fn(),
}));

const app = express();
app.use(express.json());
app.use('/api/v1', conversationRoutes);

const FARMER = 'GFARMERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const INVESTOR = 'GINVESTORBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const CONVERSATION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CONVERSATION_ID = '44444444-4444-4444-8444-444444444444';
const CAMPAIGN_ID = '33333333-3333-4333-8333-333333333333';
const READ_AT = new Date('2026-12-10T12:00:00.000Z');

function conversationRow(id: string, readStates: Array<{ lastReadAt: Date }>) {
  return {
    id,
    campaignId: CAMPAIGN_ID,
    farmerAddress: FARMER,
    investorAddress: INVESTOR,
    isArchived: false,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-11T00:00:00.000Z'),
    messages: [],
    readStates: readStates.map((state) => ({
      id: 'read-state',
      conversationId: id,
      participantAddress: 'ignored',
      lastReadMessageId: null,
      ...state,
    })),
  };
}

function listAs(wallet: string) {
  vi.mocked(verifySession).mockResolvedValue({
    walletAddress: wallet,
    sessionToken: 'token',
  });
  return request(app)
    .get('/api/v1/conversations')
    .set('Authorization', 'Bearer token');
}

describe('GET /api/v1/conversations unread state (#1594)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns each conversation's unread count for the authenticated participant", async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      conversationRow(CONVERSATION_ID, [{ lastReadAt: READ_AT }]),
      conversationRow(OTHER_CONVERSATION_ID, []),
    ]);
    vi.mocked(prisma.message.count)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(5);

    const res = await listAs(INVESTOR);

    expect(res.status).toBe(200);
    expect(
      res.body.map((c: { id: string; unreadCount: number }) => [
        c.id,
        c.unreadCount,
      ]),
    ).toEqual([
      [CONVERSATION_ID, 2],
      [OTHER_CONVERSATION_ID, 5],
    ]);
    expect(res.body[0]).not.toHaveProperty('readStates');
  });

  it("loads only the caller's own read state", async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([]);

    await listAs(INVESTOR);

    const args = vi.mocked(prisma.conversation.findMany).mock
      .calls[0][0] as any;
    expect(args.include.readStates).toEqual({
      where: { participantAddress: INVESTOR.toLowerCase() },
      take: 1,
    });
  });

  it("counts only the other participant's live messages after the caller's last read", async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      conversationRow(CONVERSATION_ID, [{ lastReadAt: READ_AT }]),
    ]);
    vi.mocked(prisma.message.count).mockResolvedValue(1);

    await listAs(INVESTOR);

    expect(prisma.message.count).toHaveBeenCalledWith({
      where: {
        conversationId: CONVERSATION_ID,
        deletedAt: null,
        NOT: { senderAddress: { equals: INVESTOR, mode: 'insensitive' } },
        createdAt: { gt: READ_AT },
      },
    });
  });

  it('counts every message from the other side when the caller never read the conversation', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      conversationRow(CONVERSATION_ID, []),
    ]);
    vi.mocked(prisma.message.count).mockResolvedValue(3);

    const res = await listAs(FARMER);

    expect(res.body[0].unreadCount).toBe(3);
    expect(prisma.message.count).toHaveBeenCalledWith({
      where: {
        conversationId: CONVERSATION_ID,
        deletedAt: null,
        NOT: { senderAddress: { equals: FARMER, mode: 'insensitive' } },
      },
    });
  });

  it("keeps each participant's count independent", async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      conversationRow(CONVERSATION_ID, [{ lastReadAt: READ_AT }]),
    ]);
    vi.mocked(prisma.message.count).mockResolvedValueOnce(0);
    const investorView = await listAs(INVESTOR);

    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      conversationRow(CONVERSATION_ID, []),
    ]);
    vi.mocked(prisma.message.count).mockResolvedValueOnce(4);
    const farmerView = await listAs(FARMER);

    expect(investorView.body[0].unreadCount).toBe(0);
    expect(farmerView.body[0].unreadCount).toBe(4);
    const [investorCall, farmerCall] = vi.mocked(prisma.message.count).mock
      .calls as any[];
    expect(investorCall[0].where.NOT.senderAddress.equals).toBe(INVESTOR);
    expect(farmerCall[0].where.NOT.senderAddress.equals).toBe(FARMER);
  });
});
