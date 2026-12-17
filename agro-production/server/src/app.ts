import express, { type Request, type Response } from 'express';
import cors from 'cors';
import logger from './config/logger.js';
import { config } from './config/index.js';
import { defaultLimiter } from './middleware/rateLimit.js';
import { jsonValidated } from './middleware/validate.js';
import { requireMetricsAuth } from './middleware/metricsAuth.js';
import {
  isGracefullyShuttingDown,
  getShutdownPhase,
} from './services/lifecycle.js';
import authRoutes from './routes/auth.js';
import campaignImageRoutes from './routes/campaignImageRoutes.js';
import campaignRoutes from './routes/campaigns.js';
import orderRoutes from './routes/orders.js';
import transactionRoutes from './routes/transactions.js';
import productRoutes from './routes/products.js';
import userRoutes from './routes/users.js';
import conversationRoutes from './routes/conversations.js';
import disputeRoutes from './routes/disputes.js';
import notificationRoutes from './routes/notifications.js';
import basketRoutes from './routes/baskets.js';
import adminReconciliationRoutes from './routes/adminReconciliation.js';
import indexerRoutes from './routes/indexer.js';
import weatherRoutes from './routes/weather.js';
import analyticsRoutes from './routes/analytics.js';
import groupOrderRoutes from './routes/groupOrders.js';
import { globalErrorHandler } from './middleware/errors.js';
import {
  HealthResponseSchema,
  LivezResponseSchema,
  ReadyzResponseSchema,
} from './schemas/health.js';
import { serveOpenApiDocument } from './openapi/document.js';
import { getRateLimitMetrics } from './middleware/rateLimitMetrics.js';
import { getEventMetrics } from './events/metrics.js';
import { prisma } from './db/client.js';
import { server as sorobanRpcServer } from './services/sorobanRpc.js';
import { getWsClientCount } from './services/wsServer.js';

const app = express();

// Simple lifetime counter for api_requests_total Prometheus metric.
let _requestTotal = 0;

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      callback(null, true);
      return;
    }
    const allowedOrigins = config.corsOrigins;
    if (allowedOrigins.length === 0 && config.nodeEnv !== 'production') {
      callback(null, true);
      return;
    }
    if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Idempotency-Key',
    'x-api-key',
    'x-request-id',
    'x-wallet-address',
    'x-metrics-api-key',
  ],
  credentials: true,
  exposedHeaders: ['x-request-id'],
  maxAge: 3600,
};

app.use(cors(corsOptions));
app.use(express.json());
app.use(defaultLimiter);
app.use((_req: Request, _res: Response, next: express.NextFunction) => {
  _requestTotal++;
  next();
});

app.use((req: Request, _res: Response, next: express.NextFunction) => {
  if (isGracefullyShuttingDown()) {
    _res.setHeader('Connection', 'close');
    if (req.method !== 'GET') {
      _res.status(503).json({ message: 'Server is shutting down' });
      return;
    }
  }
  next();
});

app.use(authRoutes);
app.use('/api/v1', authRoutes);
app.use(campaignImageRoutes);
app.use('/api/v1', campaignImageRoutes);
app.use('/api/v1', campaignRoutes);
app.use(campaignRoutes);
app.use('/api/v1', orderRoutes);
app.use(orderRoutes);
app.use('/api/v1', transactionRoutes);
app.use('/api/v1', productRoutes);
app.use(productRoutes);
app.use('/api/v1', userRoutes);
app.use('/api/v1', conversationRoutes);
app.use('/api/v1', disputeRoutes);
app.use('/api/v1', notificationRoutes);
app.use('/api/v1', basketRoutes);
app.use('/api/v1', adminReconciliationRoutes);
app.use('/api/v1/indexer', indexerRoutes);
app.use('/api/v1', weatherRoutes);
app.use('/api/v1', analyticsRoutes);
app.use(analyticsRoutes);
// Issue #1257: Group Orders. The production client calls
// `/api/group-orders[...]` (no version suffix) through its shared
// apiClient, so the base path matches `NEXT_PUBLIC_API_URL` which
// already ends in `/api`. The v1-prefixed mount is kept alongside for
// parity with every other route.
app.use('/api', groupOrderRoutes);
app.use('/api/v1', groupOrderRoutes);

app.get('/health', (_req: Request, res: Response) => {
  logger.info('Health check endpoint hit');
  jsonValidated(res, HealthResponseSchema, 200, {
    status: 'UP',
    service: 'agro-production-server',
    env: config.nodeEnv,
    timestamp: new Date().toISOString(),
  });
});

app.get(['/livez', '/health/live'], (_req: Request, res: Response) => {
  jsonValidated(res, LivezResponseSchema, 200, {
    status: 'alive',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

app.get(['/readyz', '/health/ready'], (_req: Request, res: Response) => {
  void (async () => {
    if (isGracefullyShuttingDown()) {
      jsonValidated(res, ReadyzResponseSchema, 503, {
        status: 'not_ready',
        checks: {
          shutdown: {
            status: 'DOWN',
            message: `Server shutting down: ${getShutdownPhase()}`,
          },
        },
        lastLedger: 0,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const checks: Record<string, { status: string; message?: string }> = {};
    let lastLedger = 0;

    try {
      await prisma.$queryRaw`SELECT 1`;
      checks.database = { status: 'UP' };
    } catch (err) {
      checks.database = {
        status: 'DOWN',
        message:
          err instanceof Error
            ? 'database unreachable'
            : 'database unreachable',
      };
    }

    try {
      const latest = await sorobanRpcServer.getLatestLedger();
      lastLedger = latest.sequence;
      checks.rpc = { status: 'UP' };
    } catch (err) {
      checks.rpc = {
        status: 'DOWN',
        message:
          err instanceof Error
            ? 'RPC endpoint unreachable'
            : 'RPC endpoint unreachable',
      };
    }

    if (config.registryContractId) {
      checks.registry = { status: 'UP' };
    } else {
      logger.warn(
        '[HealthCheck] WARNING: production_escrow has no REGISTRY_CONTRACT_ID configured',
      );
      checks.registry = {
        status: 'WARN',
        message: 'REGISTRY_CONTRACT_ID not set',
      };
    }

    const ready = Object.values(checks).every(
      (c) => c.status === 'UP' || c.status === 'WARN',
    );
    const statusCode = ready ? 200 : 503;

    jsonValidated(res, ReadyzResponseSchema, statusCode, {
      status: ready ? 'ready' : 'not_ready',
      checks,
      lastLedger,
      timestamp: new Date().toISOString(),
    });
  })();
});

app.get('/api/docs/openapi.json', serveOpenApiDocument);

app.get('/metrics', requireMetricsAuth, (_req: Request, res: Response) => {
  const em = getEventMetrics();
  const lines = [
    '# HELP events_processed_total Total events indexed from Soroban contracts',
    '# TYPE events_processed_total counter',
    `events_processed_total ${em.processed}`,
    '# HELP last_indexed_ledger Last Soroban ledger sequence number indexed',
    '# TYPE last_indexed_ledger gauge',
    `last_indexed_ledger ${em.last_processed_ledger}`,
    '# HELP reorg_rollbacks_total Successful Soroban reorg rollbacks',
    '# TYPE reorg_rollbacks_total counter',
    `reorg_rollbacks_total ${em.reorg_rollbacks}`,
    '# HELP reorg_reverted_transactions_total Transaction rows deleted by successful reorg rollbacks',
    '# TYPE reorg_reverted_transactions_total counter',
    `reorg_reverted_transactions_total ${em.reorg_reverted_transactions}`,
    '# HELP ws_clients_connected Current number of connected WebSocket clients',
    '# TYPE ws_clients_connected gauge',
    `ws_clients_connected ${getWsClientCount()}`,
    '# HELP api_requests_total Total HTTP requests received since server start',
    '# TYPE api_requests_total counter',
    `api_requests_total ${_requestTotal}`,
  ];
  res
    .set('Content-Type', 'text/plain; version=0.0.4')
    .send(lines.join('\n') + '\n');
});

app.get(
  '/metrics/rate-limits',
  requireMetricsAuth,
  (_req: Request, res: Response) => {
    res.status(200).json(getRateLimitMetrics());
  },
);

app.get(
  '/metrics/events',
  requireMetricsAuth,
  (_req: Request, res: Response) => {
    res.status(200).json(getEventMetrics());
  },
);

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

app.use(globalErrorHandler);

export default app;
