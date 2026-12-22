import { WebSocket, WebSocketServer } from 'ws';
import type { Server } from 'http';
import type { RawData } from 'ws';
import jwt from 'jsonwebtoken';
import logger from '../config/logger.js';
import { config } from '../config/index.js';
import { HANDOFF_AUDIENCE } from './walletAuthService.js';
import { prisma } from '../db/client.js';

/**
 * Versioned WebSocket event types. All emitted events conform to WsEventEnvelope,
 * which uses a discriminated union to ensure type safety on the client.
 */
export type WsEventType =
  | 'campaign.created'
  | 'campaign.invested'
  | 'campaign.settled'
  | 'campaign.claimed'
  | 'investment.indexed'
  | 'order.created'
  | 'order.confirmed'
  | 'dispute.opened'
  | 'dispute.evidence_submitted'
  | 'dispute.resolved'
  | 'dispute.dismissed'
  | 'basket.created'
  | 'basket.deposit'
  | 'basket.funded'
  | 'basket.withdrawn'
  | 'basket.claimed'
  | 'transaction.status'
  | 'message.received'
  | 'message.edited'
  | 'message.deleted'
  | 'message.typing'
  | 'conversation.blocked'
  // Issue #1257: live quantity update for the Group Orders page.
  // Payload shape: { orderId: string; currentQuantity: number;
  //   targetQuantity: number; status: 'OPEN' | 'EXPIRED' | 'COMPLETED' }
  // (targetQuantity/status added for #1598).
  | 'group_order.updated'
  | 'error';

export interface WsEventEnvelope<T = unknown> {
  version: '1';
  type: WsEventType;
  payload: T;
  timestamp: string;
}

interface AuthMessage {
  type: 'auth';
  token: string;
}

interface TypingMessage {
  type: 'typing';
  conversationId: string;
  isTyping: boolean;
}

interface ClientSocket {
  ws: WebSocket;
  walletAddress: string | null;
}

/**
 * One websocket implementation used by the production HTTP server.
 * Manages client connections, broadcasts events with serialization safety,
 * and enforces backpressure to prevent unbounded buffering.
 */
export class WsServer {
  private readonly wss: WebSocketServer;
  private readonly maxQueueDepth = 100;
  private readonly clientQueues = new WeakMap<WebSocket, string[]>();
  private readonly clientSendInFlight = new WeakMap<WebSocket, boolean>();
  private readonly clientMetadata = new WeakMap<WebSocket, ClientSocket>();

  constructor(server: Server, path: string = '/ws') {
    this.wss = new WebSocketServer({ server, path });

    this.wss.on('connection', (socket: WebSocket, request) => {
      const ip = request.socket.remoteAddress ?? 'unknown';
      logger.debug('WebSocket client connected', {
        ip,
        clients: this.wss.clients.size,
      });

      const client: ClientSocket = { ws: socket, walletAddress: null };
      this.clientMetadata.set(socket, client);
      this.clientQueues.set(socket, []);

      socket.on('message', (data: RawData) => {
        void this.handleClientMessage(socket, data);
      });

      socket.on('close', () => {
        logger.debug('WebSocket client disconnected', {
          ip,
          clients: this.wss.clients.size,
        });
      });

      socket.on('error', (error: Error) => {
        logger.warn('WebSocket client error', { ip, error: error.message });
      });
    });

    this.wss.on('error', (error: Error) => {
      logger.error('WebSocket server error', { error: error.message });
    });
  }

  private async handleClientMessage(socket: WebSocket, data: RawData): Promise<void> {
    let parsed: unknown;
    try {
      const raw = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(new Uint8Array(data));
      parsed = JSON.parse(raw.toString());
    } catch {
      logger.warn('WebSocket received non-JSON message; closing connection');
      socket.close(4001, 'Bad Request');
      return;
    }

    const client = this.clientMetadata.get(socket);
    if (!client) return;
    if (typeof parsed !== 'object' || parsed === null) {
      socket.close(4001, 'Bad Request');
      return;
    }

    const msg = parsed as AuthMessage | TypingMessage;
    if (msg.type === 'typing') {
      if (!client.walletAddress || !msg.conversationId || typeof msg.isTyping !== 'boolean') return;
      try {
        const conversation = await prisma.conversation.findUnique({
          where: { id: msg.conversationId },
        });
        if (!conversation) return;
        const wallet = client.walletAddress.toLowerCase();
        const otherParty =
          conversation.farmerAddress.toLowerCase() === wallet
            ? conversation.investorAddress
            : conversation.investorAddress.toLowerCase() === wallet
              ? conversation.farmerAddress
              : null;
        if (!otherParty) return;
        this.sendTo(otherParty, 'message.typing', {
          conversationId: msg.conversationId,
          walletAddress: client.walletAddress,
          isTyping: msg.isTyping,
        });
      } catch (error) {
        logger.warn('Unable to deliver WebSocket typing indicator', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (msg.type !== 'auth' || !msg.token) return;
    try {
      const payload = jwt.verify(msg.token, config.jwtSecret) as {
        walletAddress?: string;
        aud?: string | string[];
        type?: string;
      };

      // Reject SSO handoff tokens — they are single-use and must be redeemed
      // via POST /auth/handoff, never used directly as a session credential.
      const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (aud.includes(HANDOFF_AUDIENCE)) {
        logger.warn('WebSocket auth rejected: SSO handoff token cannot be used as a session');
        socket.close(4001, 'Unauthorized');
        return;
      }

      if (!payload.walletAddress) {
        logger.warn('WebSocket auth rejected: token missing walletAddress');
        socket.close(4001, 'Unauthorized');
        return;
      }

      client.walletAddress = payload.walletAddress;
      logger.debug(`WebSocket client authenticated: ${client.walletAddress}`);
    } catch (error) {
      logger.warn('WebSocket auth token invalid; closing connection', {
        error: error instanceof Error ? error.message : String(error),
      });
      socket.close(4001, 'Unauthorized');
    }
  }

  broadcast<T>(type: WsEventType, payload: T): void {
    let message: string;
    try {
      message = JSON.stringify({
        version: '1',
        type,
        payload,
        timestamp: new Date().toISOString(),
      } satisfies WsEventEnvelope<T>);
    } catch (error) {
      logger.warn('Unable to serialize WebSocket message', {
        type,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const client of this.wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;

      const queue = this.clientQueues.get(client);
      if (queue) {
        if (queue.length >= this.maxQueueDepth) {
          queue.shift();
          logger.warn(
            'WebSocket send queue exceeded, dropping oldest message',
            {
              clientCount: this.wss.clients.size,
              queueDepth: this.maxQueueDepth,
            },
          );
        }
        queue.push(message);
      }

      this.flushQueue(client, type);
    }
  }

  broadcastToMany<T>(
    walletAddresses: string[],
    type: WsEventType,
    payload: T,
  ): void {
    const targets = new Set(
      walletAddresses
        .filter((address): address is string => Boolean(address))
        .map((address) => address.toLowerCase()),
    );
    if (targets.size === 0) return;

    let message: string;
    try {
      message = JSON.stringify({
        version: '1',
        type,
        payload,
        timestamp: new Date().toISOString(),
      } satisfies WsEventEnvelope<T>);
    } catch (error) {
      logger.warn('Unable to serialize WebSocket message', {
        type,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const client of this.wss.clients) {
      const metadata = this.clientMetadata.get(client);
      if (!metadata || client.readyState !== WebSocket.OPEN) continue;
      const wallet = metadata.walletAddress?.toLowerCase();
      if (!wallet || !targets.has(wallet)) continue;

      const queue = this.clientQueues.get(client);
      if (queue) {
        if (queue.length >= this.maxQueueDepth) {
          queue.shift();
          logger.warn(
            'WebSocket send queue exceeded, dropping oldest message',
            {
              clientCount: this.wss.clients.size,
              queueDepth: this.maxQueueDepth,
            },
          );
        }
        queue.push(message);
      }

      this.flushQueue(client, type);
    }
  }

  sendTo<T>(walletAddress: string, type: WsEventType, payload: T): void {
    let message: string;
    try {
      message = JSON.stringify({
        version: '1',
        type,
        payload,
        timestamp: new Date().toISOString(),
      } satisfies WsEventEnvelope<T>);
    } catch (error) {
      logger.warn('Unable to serialize WebSocket message', {
        type,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const client of this.wss.clients) {
      const metadata = this.clientMetadata.get(client);
      if (!metadata || client.readyState !== WebSocket.OPEN) continue;

      if (
        metadata.walletAddress?.toLowerCase() !== walletAddress.toLowerCase()
      ) {
        continue;
      }

      const queue = this.clientQueues.get(client);
      if (queue) {
        if (queue.length >= this.maxQueueDepth) {
          queue.shift();
          logger.warn(
            'WebSocket send queue exceeded, dropping oldest message',
            {
              clientCount: this.wss.clients.size,
              queueDepth: this.maxQueueDepth,
            },
          );
        }
        queue.push(message);
      }

      this.flushQueue(client, type);
    }
  }

  private flushQueue(client: WebSocket, type: WsEventType): void {
    const queue = this.clientQueues.get(client);
    if (!queue || queue.length === 0 || this.clientSendInFlight.get(client)) return;

    const message = queue[0];
    this.clientSendInFlight.set(client, true);
    client.send(message, (error: Error | undefined) => {
      this.clientSendInFlight.set(client, false);
      if (error) {
        logger.debug('WebSocket delivery failed', {
          type,
          error: error.message,
        });
        process.nextTick(() => this.flushQueue(client, type));
        return;
      }
      if (queue[0] === message) {
        queue.shift();
      }
      if (queue.length > 0) {
        process.nextTick(() => this.flushQueue(client, type));
      }
    });
  }

  get clientCount(): number {
    return this.wss.clients.size;
  }

  drain(): Promise<void> {
    return new Promise((resolve) => {
      const clients = Array.from(this.wss.clients);
      if (clients.length === 0) {
        resolve();
        return;
      }

      let remaining = clients.length;
      const timeout = setTimeout(() => {
        logger.warn(
          'WebSocket drain timed out, terminating remaining connections',
        );
        for (const c of clients) {
          if (c.readyState === c.OPEN) {
            c.terminate();
          }
        }
        resolve();
      }, 5000);

      for (const client of clients) {
        try {
          const msg = JSON.stringify({
            version: '1',
            type: 'server.shutdown',
            payload: { reason: 'graceful_shutdown' },
            timestamp: new Date().toISOString(),
          });
          client.send(msg, () => {
            client.close(1001, 'Server shutting down');
            remaining--;
            if (remaining <= 0) {
              clearTimeout(timeout);
              resolve();
            }
          });
        } catch {
          client.terminate();
          remaining--;
          if (remaining <= 0) {
            clearTimeout(timeout);
            resolve();
          }
        }
      }
    });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.wss.close((error) => (error ? reject(error) : resolve()));
    });
  }
}
let activeServer: WsServer | null = null;

export function attachWebSocketServer(server: Server): void {
  if (activeServer) {
    throw new Error('WebSocket server is already attached');
  }
  activeServer = new WsServer(server, '/ws');
  logger.info('WebSocket server attached at /ws');
}

export function broadcast(type: WsEventType, payload: unknown): void {
  activeServer?.broadcast(type, payload);
}

export function broadcastTo(
  walletAddress: string,
  type: WsEventType,
  payload: unknown,
): void {
  activeServer?.sendTo(walletAddress, type, payload);
}

export function broadcastToMany(
  walletAddresses: string[],
  type: WsEventType,
  payload: unknown,
): void {
  activeServer?.broadcastToMany(walletAddresses, type, payload);
}

export function getWsClientCount(): number {
  return activeServer?.clientCount ?? 0;
}

export function closeWebSocketServer(): Promise<void> {
  if (!activeServer) return Promise.resolve();
  return activeServer.close().then(() => {
    activeServer = null;
    logger.info('WebSocket server closed');
  });
}

export function drainWebSocketServer(): Promise<void> {
  const server = activeServer;
  if (!server) return Promise.resolve();
  return server.drain();
}
