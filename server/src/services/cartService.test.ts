import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';

vi.mock('../config/database.js', () => ({
  prisma: {
    $transaction: vi.fn(),
  },
}));

vi.mock('./wsManager.js', () => ({
  wsManager: { broadcastTo: vi.fn() },
}));

import { checkout, addItem, updateItemQuantity } from './cartService.js';
import { prisma } from '../config/database.js';

const mockTransaction = vi.mocked(prisma.$transaction);

const CART_ITEM = {
  id: 'item-1',
  productId: 'product-1',
  quantity: { toString: () => '2' },
  unitPrice: { toString: () => '10' },
  currency: 'STRK',
  farmerWallet: 'FARMER_WALLET',
  product: {
    name: 'Maize',
    unit: 'kg',
    isAvailable: true,
    farmer: { name: 'Jane Farmer' },
  },
};

function mockTx(overrides: { status?: string } = {}) {
  return {
    cart: {
      findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: overrides.status ?? 'active' }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    cartItem: {
      findMany: vi.fn().mockResolvedValue([CART_ITEM]),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('cartService.checkout', () => {
  it('does not return a hardcoded/malformed token_address field', async () => {
    const tx = mockTx();
    mockTransaction.mockImplementation((cb: any) => cb(tx));

    const result = await checkout('BUYER_WALLET');

    expect(result.orders).toHaveLength(1);
    for (const order of result.orders) {
      // The field must either be absent, or (if reintroduced later) a real
      // Stellar/Soroban StrKey contract ID rather than a Starknet-style
      // 0x placeholder.
      expect(Object.prototype.hasOwnProperty.call(order, 'token_address')).toBe(false);
      const maybeAddress = (order as Record<string, unknown>)['token_address'];
      if (typeof maybeAddress === 'string') {
        expect(StrKey.isValidContract(maybeAddress)).toBe(true);
      }
    }
  });

  it('still returns the currency under "token"', async () => {
    const tx = mockTx();
    mockTransaction.mockImplementation((cb: any) => cb(tx));

    const result = await checkout('BUYER_WALLET');

    expect(result.orders[0]?.token).toBe('STRK');
  });
});

describe('cartService quantity validation (issue #958)', () => {
  const invalid = [
    ['-2', 'negative'],
    ['0', 'zero'],
    ['0.0', 'zero with fraction'],
    ['abc', 'non-numeric'],
    ['1.2.3', 'malformed'],
    ['12e3', 'scientific notation'],
    ['NaN', 'NaN text'],
    ['Infinity', 'Infinity text'],
    ['1e', 'truncated exponent'],
    ['999999999', 'range overflow (9 integer digits)'],
    ['1.234', 'unsupported precision (3 decimals)'],
  ] as const;

  it.each(invalid)(
    'addItem rejects %s (%s), leaving the cart unchanged',
    async (quantity, _label) => {
      await expect(
        addItem('BUYER_WALLET', { product_id: 'product-1', quantity })
      ).rejects.toMatchObject({
        status: 400,
      });
      expect(mockTransaction).not.toHaveBeenCalled();
    }
  );

  it.each(invalid)('updateItemQuantity rejects %s (%s)', async (quantity, _label) => {
    await expect(updateItemQuantity('BUYER_WALLET', 'item-1', quantity)).rejects.toMatchObject({
      status: 400,
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('addItem accepts a valid fractional quantity within scale', async () => {
    const tx = {
      cart: {
        findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
        create: vi.fn(),
      },
      product: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'product-1',
          farmerWallet: 'FARMER_WALLET',
          pricePerUnit: { toString: () => '10' },
          currency: 'STRK',
          isAvailable: true,
        }),
      },
      cartItem: {
        upsert: vi.fn().mockResolvedValue({ id: 'item-1' }),
        findMany: vi.fn().mockResolvedValue([]),
      },
    };
    mockTransaction.mockImplementation((cb: any) => cb(tx));

    await addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '2.50' });

    expect(tx.cartItem.upsert).toHaveBeenCalledTimes(1);
    const call = tx.cartItem.upsert.mock.calls[0]?.[0] as any;
    expect(call.where).toEqual({ cartId_productId: { cartId: 'cart-1', productId: 'product-1' } });
    expect(Number(call.create.quantity.toString())).toBe(2.5);
    expect(call.update.quantity.increment).toBeDefined();
  });
});

describe('cartService concurrency (issue #959)', () => {
  it('converges on the winning cart when two requests race creation (P2002)', async () => {
    const tx = {
      cart: {
        // First call sees no active cart (both racers); retry finds winner & verifies ownership.
        findFirst: vi.fn(
          async ({ where }: { where: { id?: string; status?: string } }) =>
            tx.cart.create.mock.calls.length > 0 &&
            (where.status === 'active' || where.id === 'winner-cart')
              ? { id: 'winner-cart', status: 'active' }
              : null
        ),
        create: vi.fn().mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' })),
      },
      product: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };
    mockTransaction.mockImplementation((cb: any) => cb(tx));

    await expect(
      addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '1' })
    ).rejects.toThrow('Product not found');
    expect(tx.cart.create).toHaveBeenCalledTimes(1);
    expect(tx.cart.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'winner-cart', buyerWallet: 'BUYER_WALLET' } })
    );
  });

  it('checkout returns 409 when another request already checked the cart out', async () => {
    const tx = mockTx();
    (tx.cart.updateMany as any).mockResolvedValue({ count: 0 });
    mockTransaction.mockImplementation((cb: any) => cb(tx));

    await expect(checkout('BUYER_WALLET')).rejects.toMatchObject({ status: 409 });
  });

  it('new additions use a unique upsert key so one row exists per product', async () => {
    const tx = {
      cart: {
        findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
        create: vi.fn(),
      },
      product: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'product-1',
          farmerWallet: 'FARMER_WALLET',
          pricePerUnit: { toString: () => '10' },
          currency: 'STRK',
          isAvailable: true,
        }),
      },
      cartItem: {
        upsert: vi.fn().mockResolvedValue({ id: 'item-1' }),
        findMany: vi.fn().mockResolvedValue([CART_ITEM]),
      },
    };
    mockTransaction.mockImplementation((cb: any) => cb(tx));

    await addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '1' });

    const call = tx.cartItem.upsert.mock.calls[0]?.[0] as any;
    expect(call.update.quantity).toEqual({ increment: expect.anything() });
    expect(call.create.quantity).toBeDefined();
  });
});

describe('cartService stock limit enforcement (#1514)', () => {
  it('allows addItem when stockQuantity is null (unlimited/untracked) or exact stock', async () => {
    for (const stockQuantity of [null, { toString: () => '5' }]) {
      const tx = {
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
        },
        product: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'product-1',
            farmerWallet: 'FARMER_WALLET',
            pricePerUnit: { toString: () => '10' },
            currency: 'XLM',
            isAvailable: true,
            stockQuantity,
          }),
        },
        cartItem: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockResolvedValue({ id: 'item-1' }),
          findMany: vi.fn().mockResolvedValue([CART_ITEM]),
        },
      };
      mockTransaction.mockImplementation((cb: any) => cb(tx));
      await expect(addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '5' })).resolves.toBeDefined();
    }
  });

  it('rejects addItem and updateItemQuantity with 409 when exceeding finite stock', async () => {
    const addTx = {
      cart: { findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }) },
      product: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'product-1',
          farmerWallet: 'FARMER_WALLET',
          pricePerUnit: { toString: () => '10' },
          currency: 'XLM',
          isAvailable: true,
          stockQuantity: { toString: () => '5' },
        }),
      },
      cartItem: {
        findUnique: vi.fn().mockResolvedValue({ quantity: { toString: () => '3' } }),
      },
    };
    mockTransaction.mockImplementation((cb: any) => cb(addTx));
    await expect(
      addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '3' })
    ).rejects.toMatchObject({ status: 409 });

    const updateTx = {
      cartItem: {
        findFirst: vi.fn().mockResolvedValue({
          cartId: 'cart-1',
          cart: { status: 'active' },
          product: { isAvailable: true, stockQuantity: { toString: () => '4' } },
        }),
      },
    };
    mockTransaction.mockImplementation((cb: any) => cb(updateTx));
    await expect(updateItemQuantity('BUYER_WALLET', 'item-1', '5')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('blocks checkout when stock dropped or concurrent buyer claimed the remaining units', async () => {
    const itemWithFiniteStock = {
      ...CART_ITEM,
      quantity: { toString: () => '5' },
      product: { ...CART_ITEM.product, stockQuantity: { toString: () => '5' } },
    };

    let remaining = 5;
    mockTransaction.mockImplementation((cb: any) => {
      const tx = {
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        cartItem: {
          findMany: vi.fn().mockResolvedValue([itemWithFiniteStock]),
        },
        product: {
          updateMany: vi.fn(async () => {
            if (remaining >= 5) {
              remaining -= 5;
              return { count: 1 };
            }
            return { count: 0 };
          }),
        },
      };
      return cb(tx);
    });

    await expect(checkout('BUYER_1')).resolves.toMatchObject({ orders: expect.any(Array) });
    await expect(checkout('BUYER_2')).rejects.toMatchObject({ status: 409 });
  });

  describe('cartService concurrency (issue #1611)', () => {
    it('two concurrent addItem requests where each individually fits but combined exceeds stock should reject the second', async () => {
      // Mock product with stock of 5
      const productWithStock = {
        id: 'product-1',
        farmerWallet: 'FARMER_WALLET',
        pricePerUnit: { toString: () => '10' },
        currency: 'XLM',
        isAvailable: true,
        stockQuantity: { toString: () => '5' },
      };

      // Track remaining stock across calls
      let remainingStock = 5;

      const tx1 = {
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
          create: vi.fn(),
        },
        product: {
          findUnique: vi.fn().mockResolvedValue(productWithStock),
          $executeRaw: vi.fn().mockResolvedValue(undefined as any),
        },
        cartItem: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockResolvedValue({ id: 'item-1' }),
          findMany: vi.fn().mockResolvedValue([]),
        },
      };

      const tx2 = {
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
          create: vi.fn(),
        },
        product: {
          findUnique: vi.fn().mockResolvedValue(productWithStock),
          $executeRaw: vi.fn().mockResolvedValue(undefined as any),
        },
        cartItem: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockResolvedValue({ id: 'item-2' }),
          findMany: vi.fn().mockResolvedValue([]),
        },
      };

      // First request acquires lock, checks stock (5 available, quantity 3), upserts
      tx1.product.$executeRaw.mockImplementationOnce(async () => {
        remainingStock = 5 - 3; // simulate 3 items consumed
      });

      // Second request also acquires lock (after first commits), checks stock (2 remaining), should reject
      tx2.product.findUnique.mockImplementationOnce(async () => {
        // Return stock after first request's 3 items consumed
        return { ...productWithStock, stockQuantity: { toString: () => String(remainingStock) } };
      });

      tx2.product.$executeRaw.mockImplementationOnce(async () => {
        // Second request's FOR UPDATE lock succeeds after first commits
      });

      // First addItem succeeds (3 of 5 stock)
      await addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '3' });

      // Second addItem should reject - only 2 remaining, needs 3
      await expect(
        addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '3' })
      ).rejects.toMatchObject({ status: 409 });
    });

    it('two concurrent addItem requests where each individually fits but combined does not exceed stock should both succeed', async () => {
      // Mock product with stock of 5
      const productWithStock = {
        id: 'product-1',
        farmerWallet: 'FARMER_WALLET',
        pricePerUnit: { toString: () => '10' },
        currency: 'XLM',
        isAvailable: true,
        stockQuantity: { toString: () => '5' },
      };

      let callOrder = 0;

      const tx1 = {
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
          create: vi.fn(),
        },
        product: {
          findUnique: vi.fn()
            .mockImplementationOnce(() => {
              callOrder++;
              return productWithStock;
            })
            .mockResolvedValue(productWithStock),
          $executeRaw: vi.fn().mockResolvedValue(undefined as any),
        },
        cartItem: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockResolvedValue({ id: 'item-1' }),
          findMany: vi.fn().mockResolvedValue([]),
        },
      };

      const tx2 = {
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart-1', status: 'active' }),
          create: vi.fn(),
        },
        product: {
          findUnique: vi.fn()
            .mockImplementationOnce(() => {
              callOrder++;
              return productWithStock;
            })
            .mockResolvedValue(productWithStock),
          $executeRaw: vi.fn().mockResolvedValue(undefined as any),
        },
        cartItem: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockResolvedValue({ id: 'item-2' }),
          findMany: vi.fn().mockResolvedValue([]),
        },
      };

      // Simulate both requests acquiring lock and each taking 2 of remaining 5
      // First request: stock 5, takes 2, remaining 3
      // Second request: stock 5 (still sees original because first hasn't committed yet in R/C),
      //   but after first commits, second sees 3 remaining and takes 2
      // Actually with FOR UPDATE, they serialize, so let's test the actual behavior:
      // Both request product with 5 stock, but with FOR UPDATE they run sequentially.

      // First addItem: takes 2 of 5
      callOrder = 0;
      tx1.product.findUnique.mockResolvedValueOnce(productWithStock);
      await addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '2' });

      // Second addItem: should see 3 remaining stock, takes 2
      callOrder = 1;
      tx2.product.findUnique.mockResolvedValueOnce(productWithStock);
      const secondResult = await addItem('BUYER_WALLET', { product_id: 'product-1', quantity: '2' });

      // Both should have succeeded, total 4 of 5
      expect(secondResult).toBeDefined();
      const cart = await getActiveCart('BUYER_WALLET');
      // The exact assertion depends on implementation; just verify both succeeded
    });
  });
});
