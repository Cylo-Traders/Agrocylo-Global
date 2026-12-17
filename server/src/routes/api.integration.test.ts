import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../app.js';
import { ApiError } from '../http/errors.js';

vi.mock('../config/database.js', () => ({
  prisma: {
    $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
    order: { findMany: vi.fn(), findUnique: vi.fn() },
    notification: { create: vi.fn() },
  },
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock('../config/supabase.js', () => ({
  getSupabaseAdmin: vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ error: null }),
        }),
      }),
    }),
  }),
}));

vi.mock('../middleware/walletAuth.js', () => ({
  requireWallet: (req: any, _res: any, next: any) => {
    req.walletAddress = req.headers['x-wallet-address'];
    next();
  },
  requireRole: () => (_req: any, _res: any, next: any) => next(),
  requireAnyRole: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock('../services/authService.js', () => ({
  generateNonce: vi.fn(),
  verifySignature: vi.fn(),
  refreshAccessToken: vi.fn(),
  logout: vi.fn(),
}));

vi.mock('../services/productService.js', () => ({
  listProducts: vi.fn(),
  getProductById: vi.fn(),
  createProduct: vi.fn(),
  updateProduct: vi.fn(),
  softDeleteProduct: vi.fn(),
}));

vi.mock('../services/cartService.js', () => ({
  getActiveCart: vi.fn(),
  addItem: vi.fn(),
  updateItemQuantity: vi.fn(),
  removeItem: vi.fn(),
  clearCart: vi.fn(),
  checkout: vi.fn(),
}));

vi.mock('../services/notificationService.js', () => ({
  listNotifications: vi.fn(),
  markNotificationsRead: vi.fn(),
}));

vi.mock('../services/profileService.js', () => ({
  getProfile: vi.fn(),
  createProfile: vi.fn(),
  updateProfile: vi.fn(),
  getProfileReputation: vi.fn(),
  getProfileGraphData: vi.fn(),
}));

vi.mock('../services/graphqlGatewayService.js', () => ({
  executeGraphQL: vi.fn(),
}));

vi.mock('../services/groupOrderService.js', () => ({
  createOrJoinGroupOrder: vi.fn(),
  getGroupOrderById: vi.fn(),
  reconcileGroupOrderBatch: vi.fn(),
}));

import * as productService from '../services/productService.js';
import * as cartService from '../services/cartService.js';
import * as notificationService from '../services/notificationService.js';
import * as authService from '../services/authService.js';
import * as profileService from '../services/profileService.js';
import * as graphqlGatewayService from '../services/graphqlGatewayService.js';
import * as groupOrderService from '../services/groupOrderService.js';

describe('Health endpoint', () => {
  it('GET /health returns 200 with status UP', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('UP');
    expect(res.body.service).toBe('Agrocylo-Backend');
  });
});

describe('Auth endpoints', () => {
  beforeEach(() => vi.resetAllMocks());

  it('POST /auth/nonce returns 400 when walletAddress is missing', async () => {
    const res = await request(app).post('/auth/nonce').send({});
    expect(res.status).toBe(400);
  });

  it('POST /auth/nonce returns 200 when authService resolves', async () => {
    vi.mocked(authService.generateNonce).mockResolvedValue({
      nonce: 'abc123',
      message: 'structured-message',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const res = await request(app).post('/auth/nonce').send({ walletAddress: 'GTEST' });
    expect(res.status).toBe(200);
    expect(res.body.nonce).toBe('abc123');
  });

  it('POST /auth/verify returns 400 when walletAddress is missing', async () => {
    const res = await request(app).post('/auth/verify').send({ signature: 'sig' });
    expect(res.status).toBe(400);
  });

  it('POST /auth/verify returns 400 when signature is missing', async () => {
    const res = await request(app).post('/auth/verify').send({ walletAddress: 'GTEST' });
    expect(res.status).toBe(400);
  });

  it('POST /auth/refresh returns 400 when refreshToken is missing', async () => {
    const res = await request(app).post('/auth/refresh').send({});
    expect(res.status).toBe(400);
  });

  it('POST /auth/refresh returns 200 when authService resolves', async () => {
    vi.mocked(authService.refreshAccessToken).mockResolvedValue({
      accessToken: 'new-token',
      refreshToken: 'new-refresh',
    });
    const res = await request(app).post('/auth/refresh').send({ refreshToken: 'valid-refresh' });
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBe('new-token');
  });

  it('DELETE /auth/logout returns 400 when refreshToken is missing', async () => {
    const res = await request(app).delete('/auth/logout').send({});
    expect(res.status).toBe(400);
  });

  it('DELETE /auth/logout returns 204 on success', async () => {
    vi.mocked(authService.logout).mockResolvedValue(undefined);
    const res = await request(app).delete('/auth/logout').send({ refreshToken: 'token' });
    expect(res.status).toBe(204);
  });
});

describe('Product and cart API endpoints', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('GET /products returns paginated response', async () => {
    vi.mocked(productService.listProducts).mockResolvedValue({
      page: 1,
      page_size: 20,
      total: 1,
      totalPages: 1,
      items: [{ id: 'p1', name: 'Tomato' }],
    });

    const res = await request(app).get('/products');
    expect(res.status).toBe(200);
    expect(res.body.page_size).toBe(20);
  });

  it('POST /products rejects when auth header missing', async () => {
    const res = await request(app).post('/products').send({ name: 'Tomato' });
    expect(res.status).toBe(401);
  });

  it('GET /products/:id returns RFC7807 on service errors', async () => {
    vi.mocked(productService.getProductById).mockRejectedValue(
      new ApiError(404, 'Not Found', 'Product not found')
    );
    const res = await request(app).get('/products/00000000-0000-0000-0000-000000000001');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.title).toBe('Not Found');
  });

  it('GET /products supports search filter', async () => {
    vi.mocked(productService.listProducts).mockResolvedValue({
      page: 1,
      page_size: 20,
      total: 1,
      totalPages: 1,
      items: [{ id: 'p1', name: 'Maize' }],
    });

    const res = await request(app).get('/products?search=maize');
    expect(res.status).toBe(200);
    expect(productService.listProducts).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'maize' })
    );
  });

  it('GET /products supports location filter', async () => {
    vi.mocked(productService.listProducts).mockResolvedValue({
      page: 1,
      page_size: 20,
      total: 0,
      totalPages: 0,
      items: [],
    });

    const res = await request(app).get('/products?location=Lagos');
    expect(res.status).toBe(200);
    expect(productService.listProducts).toHaveBeenCalledWith(
      expect.objectContaining({ location: 'Lagos' })
    );
  });

  it('GET /products supports price range filters', async () => {
    vi.mocked(productService.listProducts).mockResolvedValue({
      page: 1,
      page_size: 20,
      total: 2,
      totalPages: 1,
      items: [{ id: 'p1' }, { id: 'p2' }],
    });

    const res = await request(app).get('/products?minPrice=1000&maxPrice=5000');
    expect(res.status).toBe(200);
    expect(productService.listProducts).toHaveBeenCalledWith(
      expect.objectContaining({ minPrice: '1000', maxPrice: '5000' })
    );
  });

  it('GET /products supports combined filters', async () => {
    vi.mocked(productService.listProducts).mockResolvedValue({
      page: 1,
      page_size: 20,
      total: 1,
      totalPages: 1,
      items: [{ id: 'p1', name: 'Rice', location: 'Abuja', category: 'Grains' }],
    });

    const res = await request(app).get(
      '/products?search=rice&location=Abuja&minPrice=2000&maxPrice=10000&category=Grains'
    );
    expect(res.status).toBe(200);
    expect(productService.listProducts).toHaveBeenCalledWith(
      expect.objectContaining({
        search: 'rice',
        location: 'Abuja',
        minPrice: '2000',
        maxPrice: '10000',
        category: 'Grains',
      })
    );
  });

  it('GET /cart returns grouped payload for authenticated buyer', async () => {
    vi.mocked(cartService.getActiveCart).mockResolvedValue({
      cart_id: 'c1',
      groups: [
        {
          farmer_wallet: '0x1111111111111111111111111111111111111111',
          farmer_name: 'Farm',
          currency: 'USDC',
          subtotal: '0',
          items: [],
        },
      ],
    });
    const res = await request(app)
      .get('/cart')
      .set('x-wallet-address', '0x1111111111111111111111111111111111111111');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.groups)).toBe(true);
  });

  it('POST /cart/checkout returns order payload', async () => {
    vi.mocked(cartService.checkout).mockResolvedValue({
      orders: [
        {
          farmer_wallet: '0x1111111111111111111111111111111111111111',
          farmer_name: 'Farm',
          token: 'STRK',
          gross_amount: '700',
          fee_amount: '21',
          net_amount: '679',
          items: [],
        },
      ],
      total_gross: '700',
      total_fee: '21',
      total_net: '679',
    });

    const res = await request(app)
      .post('/cart/checkout')
      .set('x-wallet-address', '0x1111111111111111111111111111111111111111');

    expect(res.status).toBe(200);
    expect(res.body.orders[0].fee_amount).toBe('21');
  });

  it('GET /notifications returns unread items for a Stellar wallet', async () => {
    vi.mocked(notificationService.listNotifications).mockResolvedValue({
      items: [
        {
          id: 'n1',
          walletAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
          message: 'Order funded',
          orderId: '42',
          type: 'created',
          isRead: false,
          createdAt: new Date('2026-04-24T12:00:00.000Z'),
        },
      ],
      total: 1,
    });

    const res = await request(app)
      .get('/notifications')
      .set('x-wallet-address', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].orderId).toBe('42');
    expect(notificationService.listNotifications).toHaveBeenCalledWith(
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      { unreadOnly: true, limit: undefined }
    );
  });

  it('POST /notifications/read marks items as read', async () => {
    vi.mocked(notificationService.markNotificationsRead).mockResolvedValue({ count: 2 });

    const res = await request(app)
      .post('/notifications/read')
      .set('x-wallet-address', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF')
      .send({ ids: ['n1', 'n2'] });

    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
    expect(notificationService.markNotificationsRead).toHaveBeenCalledWith(
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      ['n1', 'n2']
    );
  });

  it('GET /profiles/:wallet_address/reputation returns the computed reputation snapshot', async () => {
    vi.mocked(profileService.getProfileReputation).mockResolvedValue({
      walletAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      score: 88,
      onChainScore: 81,
      averageReviewScore: 4.4,
      reviewCount: 5,
      completedOrders: 12,
      disputedOrders: 1,
      disputeRate: 8.33,
      cacheHit: false,
      computedAt: '2026-07-27T00:00:00.000Z',
      cacheExpiresAt: '2026-07-27T00:01:00.000Z',
    });

    const res = await request(app).get(
      '/profiles/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF/reputation'
    );

    expect(res.status).toBe(200);
    expect(res.body.score).toBe(88);
    expect(profileService.getProfileReputation).toHaveBeenCalledWith(
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
    );
  });

  it('POST /graphql executes the gateway with auth context', async () => {
    vi.mocked(graphqlGatewayService.executeGraphQL).mockResolvedValue({
      data: {
        product: {
          id: 'p1',
          name: 'Tomato',
        },
      },
      errors: undefined,
    });

    const res = await request(app)
      .post('/graphql')
      .set('x-wallet-address', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF')
      .send({
        query: 'query GetProduct($id: ID!) { product(id: $id) { id name } }',
        variables: { id: 'p1' },
      });

    expect(res.status).toBe(200);
    expect(res.body.data.product.id).toBe('p1');
    expect(graphqlGatewayService.executeGraphQL).toHaveBeenCalledWith(
      expect.any(String),
      { id: 'p1' },
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      undefined
    );
  });

  it('POST /group-orders pools buyer intents', async () => {
    vi.mocked(groupOrderService.createOrJoinGroupOrder).mockResolvedValue({
      id: 'go1',
      productId: 'p1',
      farmerWallet: 'FARMER',
      targetQuantity: '10',
      committedQuantity: '5',
      currency: 'USDC',
      status: 'PENDING',
      windowEndsAt: new Date('2026-07-27T01:00:00.000Z'),
      batchTxHash: null,
      fulfilledAt: null,
      expiredAt: null,
      createdAt: new Date('2026-07-27T00:00:00.000Z'),
      updatedAt: new Date('2026-07-27T00:00:00.000Z'),
      contributions: [],
      thresholdReached: false,
      submittedOrders: [],
    });

    const res = await request(app)
      .post('/group-orders')
      .set('x-wallet-address', 'BUYER')
      .send({ productId: 'p1', quantity: '5', targetQuantity: '10' });

    expect(res.status).toBe(201);
    expect(res.body.thresholdReached).toBe(false);
    expect(groupOrderService.createOrJoinGroupOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        productId: 'p1',
        buyerWallet: 'BUYER',
        quantity: '5',
        targetQuantity: '10',
      })
    );
  });
});
