import { Router, type Request, type Response } from 'express';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import {
  jsonValidated,
  validateBody,
  validateParams,
  validateQuery,
  validateResponse,
} from '../middleware/validate.js';
import { problemDetail } from '../middleware/errors.js';
import { writeLimiter } from '../middleware/rateLimit.js';
import { requireWallet, type WalletRequest } from '../middleware/walletAuth.js';
import { broadcastTo } from '../services/wsServer.js';
import rateLimit from 'express-rate-limit';
import { config } from '../config/index.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { requireRole, type RoleRequest } from '../middleware/requireRole.js';

const router = Router();

// Campaign (farmer/investor) conversation schemas
const ConversationIdParamSchema = z.object({
  id: z.string().uuid(),
});

const CampaignIdParamSchema = z.object({
  campaignId: z.string().uuid(),
});

const MessagePaginationSchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const MessageSearchSchema = z.object({
  q: z.string().trim().min(1).max(200),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Must mirror the Prisma `@db.VarChar(4000)` column on Message.content and
// MarketplaceMessage.content in agro-production/server/prisma/schema.prisma.
// A higher value here would let oversize rows pass validation only to be
// rejected by Postgres with an opaque DB error; a lower value would reject
// content Postgres would accept. Keep aligned with the column constraint.
export const MESSAGE_CONTENT_MAX_LENGTH = 4000;

export const SendMessageSchema = z.object({
  content: z.string().min(1).max(MESSAGE_CONTENT_MAX_LENGTH),
});

export const EditMessageSchema = z.object({
  content: z.string().min(1).max(MESSAGE_CONTENT_MAX_LENGTH),
});

const BlockUserSchema = z.object({
  blockedAddress: z.string().min(1),
});

const ReportMessageSchema = z.object({
  reason: z.string().min(1).max(1000),
});

const ReviewMessageReportSchema = z.object({
  outcome: z.enum(['DISMISSED', 'ACTION_TAKEN', 'ESCALATED']),
});

// Issue #1557: body for POST /conversations/:id/read. `messageId` is
// optional so a client can simply mark "caught up to now" without
// knowing the latest message id; when provided it must be a message
// that actually belongs to this conversation (checked below).
const MarkReadSchema = z.object({
  messageId: z.string().uuid().optional(),
});

// Response schemas
const MessageResponseSchema = z.object({
  id: z.string().uuid(),
  conversationId: z.string().uuid(),
  senderAddress: z.string(),
  content: z.string(),
  createdAt: z.string().datetime(),
  editedAt: z.string().datetime().nullable().optional(),
  deletedAt: z.string().datetime().nullable().optional(),
});

const ConversationResponseSchema = z.object({
  id: z.string().uuid(),
  campaignId: z.string().uuid(),
  farmerAddress: z.string(),
  investorAddress: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

const MessageListResponseSchema = z.object({
  messages: z.array(MessageResponseSchema),
  nextCursor: z.string().optional(),
});

const MessageSearchResponseSchema = MessageListResponseSchema.extend({
  totalCount: z.number().int().nonnegative(),
});

const ConversationListResponseSchema = z.array(
  ConversationResponseSchema.extend({
    lastMessage: MessageResponseSchema.nullable(),
    isArchived: z.boolean(),
    // Issue #1594: messages from the other participant that the
    // *authenticated* participant has not read yet, derived from that
    // participant's own ConversationReadState (#1557). Each side of a
    // conversation therefore gets an independent count.
    unreadCount: z.number().int().nonnegative(),
  }),
);

const BlockedUserResponseSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  blockerAddress: z.string(),
  blockedAddress: z.string(),
});

const MessageReportResponseSchema = z.object({
  id: z.string(),
  messageId: z.string(),
  reporterAddress: z.string(),
  reason: z.string(),
});

const ReadStateResponseSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  participantAddress: z.string(),
  lastReadMessageId: z.string().nullable(),
  lastReadAt: z.string().datetime(),
});

// Message rate limiter per wallet
const messageRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  max: Math.max(1, config.rateLimitWriteMaxRequests),
  keyGenerator: (req: Request) => {
    const walletReq = req as WalletRequest;
    return walletReq.walletAddress || req.ip || 'unknown';
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many messages',
    retryAfter: `${config.rateLimitWindowMs / 1000}s`,
  },
});

interface ParticipantCheck {
  conversation: NonNullable<
    Awaited<ReturnType<typeof prisma.conversation.findUnique>>
  >;
  otherParty: string;
}

// Helper: check if wallet is a participant in the conversation (farmer or
// investor), returning the conversation and the *other* party's address for
// blocked-status checks and broadcast targeting. Wallet addresses are
// compared case-insensitively since callers may present them in either case.
async function checkParticipant(
  conversationId: string,
  walletAddress: string,
): Promise<ParticipantCheck | null> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
  });
  if (!conversation) return null;

  const wallet = walletAddress.toLowerCase();
  if (wallet === conversation.investorAddress.toLowerCase()) {
    return { conversation, otherParty: conversation.farmerAddress };
  }
  if (wallet === conversation.farmerAddress.toLowerCase()) {
    return { conversation, otherParty: conversation.investorAddress };
  }
  return null;
}

// Issue #1594: unread messages for one participant — live messages sent by
// the other side after this participant's own last read (all of them when
// the participant has never marked the conversation read).
async function countUnreadMessages(
  conversationId: string,
  walletAddress: string,
  lastReadAt: Date | undefined,
): Promise<number> {
  return prisma.message.count({
    where: {
      conversationId,
      deletedAt: null,
      NOT: { senderAddress: { equals: walletAddress, mode: 'insensitive' } },
      ...(lastReadAt ? { createdAt: { gt: lastReadAt } } : {}),
    },
  });
}

// Helper: check if wallet can access (create a conversation for) a campaign
async function canAccessCampaignConversation(
  campaignId: string,
  walletAddress: string,
): Promise<boolean> {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
  });

  if (!campaign) return false;

  const isFarmer = campaign.farmerAddress === walletAddress;
  if (isFarmer) return true;

  // Check if investor has an investment in this campaign
  const investment = await prisma.investment.findFirst({
    where: {
      campaignId,
      investorAddress: walletAddress,
    },
  });

  return !!investment;
}

// GET /campaigns/:campaignId/conversation — get conversation for campaign
router.get(
  '/conversations',
  requireWallet,
  validateResponse(ConversationListResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const conversations = await prisma.conversation.findMany({
      where: {
        OR: [
          { farmerAddress: { equals: walletAddress, mode: 'insensitive' } },
          { investorAddress: { equals: walletAddress, mode: 'insensitive' } },
        ],
      },
      include: {
        archives: { where: { walletAddress: walletAddress.toLowerCase() } },
        messages: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        readStates: {
          where: { participantAddress: walletAddress.toLowerCase() },
          take: 1,
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const unreadCounts = await Promise.all(
      conversations.map(({ id, readStates }) =>
        countUnreadMessages(id, walletAddress, readStates[0]?.lastReadAt),
      ),
    );

    jsonValidated(
      res,
      ConversationListResponseSchema,
      200,
      conversations
        .map((row, index) => {
          const { messages, readStates, archives, ...conversation } = row;
          void readStates;
          return {
            conversation,
            archive: archives[0],
            lastMessage: messages[0] ?? null,
            unreadCount: unreadCounts[index] ?? 0,
          };
        })
        .filter(
          ({ archive, lastMessage }) =>
            !archive ||
            (!!lastMessage && lastMessage.createdAt > archive.archivedAt),
        )
        .map(({ conversation, lastMessage, unreadCount }) => ({
          ...conversation,
          lastMessage,
          unreadCount,
        })),
    );
  }),
);

router.get(
  '/campaigns/:campaignId/conversation',
  requireWallet,
  validateParams(CampaignIdParamSchema),
  validateResponse(ConversationResponseSchema.or(z.null())),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { campaignId } = req.params;

    const canAccess = await canAccessCampaignConversation(
      campaignId,
      walletAddress,
    );
    if (!canAccess) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'Only farmer or investors can access campaign conversations',
      );
      return;
    }

    const conversation = await prisma.conversation.findFirst({
      where: {
        campaignId,
        OR: [
          { investorAddress: walletAddress },
          { farmerAddress: walletAddress },
        ],
      },
    });

    jsonValidated(
      res,
      ConversationResponseSchema.or(z.null()),
      200,
      conversation || null,
    );
  }),
);

// POST /campaigns/:campaignId/conversation — create conversation for campaign
router.post(
  '/campaigns/:campaignId/conversation',
  requireWallet,
  writeLimiter,
  validateParams(CampaignIdParamSchema),
  validateResponse(ConversationResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { campaignId } = req.params;

    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
    });

    if (!campaign) {
      problemDetail(
        res,
        req,
        404,
        'Campaign Not Found',
        `No campaign with id ${campaignId}`,
      );
      return;
    }

    const isFarmer = walletAddress === campaign.farmerAddress;

    if (isFarmer) {
      problemDetail(
        res,
        req,
        400,
        'Bad Request',
        'Farmer cannot initiate conversation; investors initiate by investing',
      );
      return;
    }

    const investment = await prisma.investment.findFirst({
      where: {
        campaignId,
        investorAddress: walletAddress,
      },
    });

    if (!investment) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'Only campaign investors and farmer can create conversations',
      );
      return;
    }

    const conversation = await prisma.conversation.upsert({
      where: { campaignId_investorAddress: { campaignId, investorAddress: walletAddress } },
      create: { campaignId, farmerAddress: campaign.farmerAddress, investorAddress: walletAddress },
      update: {},
    });

    jsonValidated(res, ConversationResponseSchema, 200, conversation);
  }),
);

// GET /conversations — list all conversations for authenticated wallet
router.get(
  '/conversations',
  requireWallet,
  validateResponse(z.array(ConversationResponseSchema)),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const conversations = await prisma.conversation.findMany({
      where: {
        OR: [{ farmerAddress: walletAddress }, { investorAddress: walletAddress }],
      },
      orderBy: { updatedAt: 'desc' },
    });
    jsonValidated(res, z.array(ConversationResponseSchema), 200, conversations);
  }),
);

// POST /conversations — create conversation from order/trade context
router.post(
  '/conversations',
  requireWallet,
  writeLimiter,
  validateBody(z.object({ campaignId: z.string().uuid() })),
  validateResponse(ConversationResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { campaignId } = req.body as { campaignId: string };

    const campaign = await prisma.campaign.findUnique({ where: { id: campaignId } });
    if (!campaign) {
      problemDetail(res, req, 404, 'Campaign Not Found', `No campaign with id ${campaignId}`);
      return;
    }

    if (walletAddress === campaign.farmerAddress) {
      problemDetail(res, req, 400, 'Bad Request', 'Farmer cannot initiate conversation; investors initiate by investing');
      return;
    }

    const investment = await prisma.investment.findFirst({
      where: { campaignId, investorAddress: walletAddress },
    });
    if (!investment) {
      problemDetail(res, req, 403, 'Forbidden', 'Only campaign investors can create conversations');
      return;
    }

    const conversation = await prisma.conversation.upsert({
      where: { campaignId_investorAddress: { campaignId, investorAddress: walletAddress } },
      create: { campaignId, farmerAddress: campaign.farmerAddress, investorAddress: walletAddress },
      update: {},
    });

    jsonValidated(res, ConversationResponseSchema, 200, conversation);
  }),
);

// GET /conversations/:id/messages — paginated message history
router.get(
  '/conversations/:id/messages',
  requireWallet,
  validateParams(ConversationIdParamSchema),
  validateQuery(MessagePaginationSchema),
  validateResponse(MessageListResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id } = req.params;
    const { cursor, limit } = req.query as unknown as z.infer<
      typeof MessagePaginationSchema
    >;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }

    const where: Prisma.MessageWhereInput = {
      conversationId: id,
      deletedAt: null,
    };

    const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

    if (cursor) {
      const cursorMessage = await prisma.message.findUnique({
        where: { id: cursor },
      });
      // Issue #1558: a cursor is only valid for the conversation it was
      // issued for. Without this check, a cursor minted while paging
      // conversation A could be replayed on conversation B's endpoint —
      // the cursor's `createdAt` would still be used to bound B's
      // query, letting a caller probe the timing/ordering of a
      // conversation they are not a participant of, and in general
      // break the pagination contract that a cursor names a position
      // *within* one conversation. Reject the request outright instead
      // of silently ignoring the mismatched cursor, so a client cannot
      // be misled into thinking it fetched a real "next page".
      if (cursorMessage && cursorMessage.conversationId !== id) {
        problemDetail(
          res,
          req,
          400,
          'Invalid Cursor',
          'This pagination cursor was not issued for this conversation',
        );
        return;
      }
      if (!cursorMessage) {
        problemDetail(
          res,
          req,
          400,
          'Invalid Cursor',
          'The pagination cursor is unknown',
        );
        return;
      }
      where.AND = [
        {
          OR: [
            { createdAt: { lt: cursorMessage.createdAt } },
            {
              createdAt: cursorMessage.createdAt,
              id: { lt: cursorMessage.id },
            },
          ],
        },
      ];
    }

    const messages = await prisma.message.findMany({
      where,
      orderBy,
      take: limit + 1,
    });

    let nextCursor: string | undefined;
    if (messages.length > limit) {
      nextCursor = messages[limit - 1]?.id;
      messages.pop();
    }

    messages.reverse();

    jsonValidated(res, MessageListResponseSchema, 200, {
      messages,
      nextCursor,
    });
  }),
);

router.get(
  '/conversations/:id/messages/search',
  requireWallet,
  validateParams(ConversationIdParamSchema),
  validateQuery(MessageSearchSchema),
  validateResponse(MessageSearchResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const { id } = req.params;
    const { q, cursor, limit } = req.query as unknown as z.infer<typeof MessageSearchSchema>;
    const participantCheck = await checkParticipant(id, req.walletAddress!);
    if (!participantCheck) {
      problemDetail(res, req, 403, 'Forbidden', 'You do not have access to this conversation');
      return;
    }

    const orderBy = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
    const baseWhere: Prisma.MessageWhereInput = {
      conversationId: id,
      deletedAt: null,
      content: { contains: q, mode: 'insensitive' },
    };
    const searchWhere: Prisma.MessageWhereInput = { ...baseWhere };

    if (cursor) {
      const cursorMessage = await prisma.message.findUnique({
        where: { id: cursor },
      });
      if (cursorMessage && cursorMessage.conversationId !== id) {
        problemDetail(
          res,
          req,
          400,
          'Invalid Cursor',
          'This pagination cursor was not issued for this conversation',
        );
        return;
      }
      if (!cursorMessage) {
        problemDetail(
          res,
          req,
          400,
          'Invalid Cursor',
          'The pagination cursor is unknown',
        );
        return;
      }
      searchWhere.AND = [
        {
          OR: [
            { createdAt: { gt: cursorMessage.createdAt } },
            {
              createdAt: cursorMessage.createdAt,
              id: { gt: cursorMessage.id },
            },
          ],
        },
      ];
    }

    const [messages, totalCount] = await prisma.$transaction([
      prisma.message.findMany({
        where: searchWhere,
        orderBy,
        take: limit + 1,
      }),
      prisma.message.count({
        where: baseWhere,
      }),
    ]);

    let nextCursor: string | undefined;
    if (messages.length > limit) {
      nextCursor = messages[limit - 1]?.id;
      messages.pop();
    }

    jsonValidated(res, MessageSearchResponseSchema, 200, {
      messages,
      nextCursor,
      totalCount,
    });
  }),
);

// POST /conversations/:id/messages — send a message
router.post(
  '/conversations/:id/messages',
  requireWallet,
  messageRateLimiter,
  validateParams(ConversationIdParamSchema),
  validateBody(SendMessageSchema),
  validateResponse(MessageResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id } = req.params;
    const { content } = req.body as z.infer<typeof SendMessageSchema>;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }
    const { otherParty } = participantCheck;

    // Reject if the other participant has blocked this sender.
    const block = await prisma.blockedUser.findUnique({
      where: {
        conversationId_blockerAddress_blockedAddress: {
          conversationId: id,
          blockerAddress: otherParty.toLowerCase(),
          blockedAddress: walletAddress.toLowerCase(),
        },
      },
    });
    if (block) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You have been blocked in this conversation',
      );
      return;
    }

    const message = await prisma.message.create({
      data: {
        conversationId: id,
        senderAddress: walletAddress,
        content,
      },
    });

    await prisma.conversation.update({
      where: { id },
      data: { updatedAt: new Date() },
    });

    broadcastTo(otherParty, 'message.received', message);

    jsonValidated(res, MessageResponseSchema, 201, message);
  }),
);

// PATCH /conversations/:id/messages/:messageId — edit message
router.patch(
  '/conversations/:id/messages/:messageId',
  requireWallet,
  writeLimiter,
  validateParams(
    z.object({
      id: z.string().uuid(),
      messageId: z.string().uuid(),
    }),
  ),
  validateBody(EditMessageSchema),
  validateResponse(MessageResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id, messageId } = req.params;
    const { content } = req.body as z.infer<typeof EditMessageSchema>;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }

    const message = await prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message || message.conversationId !== id) {
      // Issue #1556: a message id that exists but belongs to a
      // *different* conversation must be treated the same as "not
      // found" for this conversation — otherwise a wallet that is a
      // sender in conversation B, and merely a participant of
      // conversation A, could edit a message that actually lives in B
      // by addressing it through A's URL.
      problemDetail(
        res,
        req,
        404,
        'Message Not Found',
        `No message with id ${messageId} in conversation ${id}`,
      );
      return;
    }

    if (message.senderAddress.toLowerCase() !== walletAddress.toLowerCase()) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You can only edit your own messages',
      );
      return;
    }

    if (message.deletedAt) {
      problemDetail(res, req, 409, 'Conflict', 'Cannot edit a deleted message');
      return;
    }

    const updated = await prisma.message.update({
      where: { id: messageId },
      data: { content, editedAt: new Date() },
    });

    broadcastTo(participantCheck.otherParty, 'message.edited', updated);

    jsonValidated(res, MessageResponseSchema, 200, updated);
  }),
);

// DELETE /conversations/:id/messages/:messageId — soft delete message
router.delete(
  '/conversations/:id/messages/:messageId',
  requireWallet,
  writeLimiter,
  validateParams(
    z.object({
      id: z.string().uuid(),
      messageId: z.string().uuid(),
    }),
  ),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id, messageId } = req.params;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }

    const message = await prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message || message.conversationId !== id) {
      // Issue #1556: same cross-conversation ownership check as edit —
      // a message belonging to another conversation is not addressable
      // through this conversation's delete route.
      problemDetail(
        res,
        req,
        404,
        'Message Not Found',
        `No message with id ${messageId} in conversation ${id}`,
      );
      return;
    }

    if (message.senderAddress.toLowerCase() !== walletAddress.toLowerCase()) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You can only delete your own messages',
      );
      return;
    }

    if (message.deletedAt) {
      problemDetail(res, req, 409, 'Conflict', 'Message is already deleted');
      return;
    }

    await prisma.message.update({
      where: { id: messageId },
      data: { deletedAt: new Date() },
    });

    broadcastTo(participantCheck.otherParty, 'message.deleted', {
      id: messageId,
      conversationId: id,
    });

    res.status(204).send();
  }),
);

// POST /conversations/:id/archive (hides the conversation for the caller only)
router.post(
  '/conversations/:id/archive',
  requireWallet,
  validateParams(ConversationIdParamSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!.toLowerCase();
    const { id } = req.params;

    if (!(await checkParticipant(id, walletAddress))) {
      problemDetail(res, req, 403, 'Forbidden', 'Not a participant in this conversation');
      return;
    }

    await prisma.conversationArchive.upsert({
      where: { conversationId_walletAddress: { conversationId: id, walletAddress } },
      update: { archivedAt: new Date() },
      create: { conversationId: id, walletAddress },
    });

    res.status(204).send();
  }),
);

// POST /conversations/:id/read — mark conversation as read
//
// Issue #1557: this used to only bump the shared `conversations.updatedAt`
// column, which both participants share and which carries no per-wallet
// position — it cannot answer "has the farmer seen message X" vs "has the
// investor seen message X" independently. It now also upserts a
// `ConversationReadState` row keyed by (conversationId, the caller's own
// wallet), persisting that participant's last-read message id (when given
// and verified to belong to this conversation) and the time it was marked
// read.
router.post(
  '/conversations/:id/read',
  requireWallet,
  validateParams(ConversationIdParamSchema),
  validateBody(MarkReadSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id } = req.params;
    const { messageId } = req.body as z.infer<typeof MarkReadSchema>;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }

    if (messageId) {
      // Same cross-conversation ownership rule as #1556/#1558: a
      // last-read marker can only point at a message that actually
      // belongs to this conversation.
      const message = await prisma.message.findUnique({
        where: { id: messageId },
      });
      if (!message || message.conversationId !== id) {
        problemDetail(
          res,
          req,
          404,
          'Message Not Found',
          `No message with id ${messageId} in conversation ${id}`,
        );
        return;
      }
    }

    const participantAddress = walletAddress.toLowerCase();
    const readState = await prisma.conversationReadState.upsert({
      where: {
        conversationId_participantAddress: {
          conversationId: id,
          participantAddress,
        },
      },
      update: {
        lastReadMessageId: messageId ?? undefined,
        lastReadAt: new Date(),
      },
      create: {
        conversationId: id,
        participantAddress,
        lastReadMessageId: messageId,
        lastReadAt: new Date(),
      },
    });

    jsonValidated(res, ReadStateResponseSchema, 200, readState);
  }),
);

// GET /conversations/:id/read — this participant's own last-read position
router.get(
  '/conversations/:id/read',
  requireWallet,
  validateParams(ConversationIdParamSchema),
  validateResponse(ReadStateResponseSchema.nullable()),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id } = req.params;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }

    const readState = await prisma.conversationReadState.findUnique({
      where: {
        conversationId_participantAddress: {
          conversationId: id,
          participantAddress: walletAddress.toLowerCase(),
        },
      },
    });

    jsonValidated(res, ReadStateResponseSchema.nullable(), 200, readState);
  }),
);

// POST /conversations/:id/block — block the other participant from messaging you
router.post(
  '/conversations/:id/block',
  requireWallet,
  writeLimiter,
  validateParams(ConversationIdParamSchema),
  validateBody(BlockUserSchema),
  validateResponse(BlockedUserResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id } = req.params;
    const { blockedAddress } = req.body as z.infer<typeof BlockUserSchema>;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }

    const blockerAddress = walletAddress.toLowerCase();
    const blocked = await prisma.blockedUser.upsert({
      where: {
        conversationId_blockerAddress_blockedAddress: {
          conversationId: id,
          blockerAddress,
          blockedAddress: blockedAddress.toLowerCase(),
        },
      },
      update: {},
      create: {
        conversationId: id,
        blockerAddress,
        blockedAddress: blockedAddress.toLowerCase(),
      },
    });

    broadcastTo(blocked.blockedAddress, 'conversation.blocked', {
      conversationId: id,
    });

    jsonValidated(res, BlockedUserResponseSchema, 201, blocked);
  }),
);

// POST /conversations/:id/messages/:messageId/report — report a message
router.post(
  '/conversations/:id/messages/:messageId/report',
  requireWallet,
  writeLimiter,
  validateParams(
    z.object({
      id: z.string().uuid(),
      messageId: z.string().uuid(),
    }),
  ),
  validateBody(ReportMessageSchema),
  validateResponse(MessageReportResponseSchema),
  asyncHandler(async (req: WalletRequest, res: Response) => {
    const walletAddress = req.walletAddress!;
    const { id, messageId } = req.params;
    const { reason } = req.body as z.infer<typeof ReportMessageSchema>;

    const participantCheck = await checkParticipant(id, walletAddress);
    if (!participantCheck) {
      problemDetail(
        res,
        req,
        403,
        'Forbidden',
        'You do not have access to this conversation',
      );
      return;
    }

    const message = await prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message || message.conversationId !== id) {
      // Issue #1556: reporting is scoped to the conversation in the
      // URL too — a reporter must be a participant of the conversation
      // the message actually belongs to, not merely a participant of
      // *some* conversation plus knowledge of a message id.
      problemDetail(
        res,
        req,
        404,
        'Message Not Found',
        `No message with id ${messageId} in conversation ${id}`,
      );
      return;
    }

    const report = await prisma.messageReport.create({
      data: {
        messageId,
        reporterAddress: walletAddress.toLowerCase(),
        reason,
      },
    });

    jsonValidated(res, MessageReportResponseSchema, 201, report);
  }),
);

// Administrative report review workflow. requireWallet supplies the verified
// session wallet and requireRole prevents reporters from reading/modifying
// moderation data even if they know report ids.
router.get(
  '/admin/message-reports',
  requireWallet,
  requireRole('ADMIN'),
  asyncHandler(async (_req: RoleRequest, res: Response) => {
    const reports = await prisma.messageReport.findMany({
      orderBy: { createdAt: 'desc' },
      include: { message: { select: { id: true, conversationId: true, content: true, senderAddress: true, createdAt: true } } },
    });
    res.status(200).json(reports);
  }),
);

router.get(
  '/admin/message-reports/:id',
  requireWallet,
  requireRole('ADMIN'),
  asyncHandler(async (req: RoleRequest, res: Response) => {
    const report = await prisma.messageReport.findUnique({
      where: { id: req.params.id },
      include: { message: { select: { id: true, conversationId: true, content: true, senderAddress: true, createdAt: true } } },
    });
    if (!report) {
      problemDetail(res, req, 404, 'Report Not Found', 'No message report with this id');
      return;
    }
    res.status(200).json(report);
  }),
);

router.patch(
  '/admin/message-reports/:id/review',
  requireWallet,
  requireRole('ADMIN'),
  validateBody(ReviewMessageReportSchema),
  asyncHandler(async (req: RoleRequest, res: Response) => {
    const report = await prisma.messageReport.findUnique({
      where: { id: req.params.id },
    });
    if (!report) {
      problemDetail(res, req, 404, 'Report Not Found', 'No message report with this id');
      return;
    }
    const outcome = (req.body as z.infer<typeof ReviewMessageReportSchema>).outcome;
    const reviewedAt = new Date();
    const reviewedBy = req.walletAddress!;
    const updated = await prisma.messageReport.update({
      where: { id: req.params.id },
      data: { status: outcome, reviewOutcome: outcome, reviewedBy, reviewedAt },
    });
    await prisma.adminAuditLog.create({
      data: {
        actorAddress: reviewedBy,
        action: 'message_report_reviewed',
        resourceType: 'message_report',
        resourceId: report.id,
        details: { outcome },
      },
    });
    res.status(200).json(updated);
  }),
);

export default router;
