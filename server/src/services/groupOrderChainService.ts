import {
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { prisma } from '../config/database.js';
import logger from '../config/logger.js';

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015';
const STROOPS_PER_UNIT = 10_000_000n;
const HEX_TX_HASH_RE = /^[0-9a-f]{64}$/i;

export interface GroupOrderContributionTarget {
  contributionId: string;
  buyerWallet: string;
  amount: string;
  orderIdOnChain: string | null;
}

export interface BatchChainSubmitRequest {
  groupOrderId: string;
  farmerWallet: string;
  currency: string;
  contributions: GroupOrderContributionTarget[];
  signedXdr?: string;
}

export interface BatchChainResult {
  status: 'CONFIRMED' | 'PENDING_CONFIRMATION' | 'UNCONFIGURED' | 'FAILED';
  txHash?: string;
  orderIdsByContribution: Record<string, string>;
  error?: string;
}

function getNetworkPassphrase(): string {
  return process.env.NODE_ENV === 'production' ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE;
}

function getChainSettings() {
  return {
    rpcUrl: process.env.RPC_URL?.trim() || 'https://soroban-testnet.stellar.org',
    contractId: process.env.CONTRACT_ID?.trim() || '',
    signerSecret: process.env.GROUP_ORDER_SIGNER_SECRET?.trim() || '',
  };
}

function resolveTokenContractId(currency: string): string {
  const upper = currency.trim().toUpperCase();
  const specific = process.env[`${upper}_TOKEN_CONTRACT_ID`]?.trim();
  if (specific) return specific;
  return process.env.TOKEN_CONTRACT_ID?.trim() || '';
}

function toStroops(amount: string): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid contribution amount: ${amount}`);
  }
  const [whole, frac = ''] = trimmed.split('.');
  const paddedFrac = frac.padEnd(7, '0').slice(0, 7);
  return BigInt(whole ?? '0') * STROOPS_PER_UNIT + BigInt(paddedFrac);
}

export function isValidChainTxHash(txHash: string | null | undefined): txHash is string {
  if (!txHash) return false;
  if (txHash.startsWith('group-batch:')) return false;
  return HEX_TX_HASH_RE.test(txHash);
}

function extractOrderIdsFromReturnValue(
  returnValue: unknown,
  contributions: GroupOrderContributionTarget[]
): Record<string, string> {
  const mapped: Record<string, string> = {};
  if (returnValue === undefined || returnValue === null) return mapped;

  try {
    const native =
      typeof returnValue === 'object' && 'switch' in (returnValue as Record<string, unknown>)
        ? scValToNative(returnValue as Parameters<typeof scValToNative>[0])
        : returnValue;

    if (Array.isArray(native)) {
      if (native.length === contributions.length) {
        contributions.forEach((c, idx) => {
          const val = native[idx];
          if (val !== undefined && val !== null) {
            mapped[c.contributionId] = String(val);
          }
        });
      }
      return mapped;
    }

    if (
      (typeof native === 'bigint' || typeof native === 'number' || typeof native === 'string') &&
      contributions.length === 1
    ) {
      const first = contributions[0];
      const str = String(native).trim();
      if (str && first) mapped[first.contributionId] = str;
    }
  } catch {
    return {};
  }
  return mapped;
}

async function lookupIndexedOrdersForTx(
  txHash: string,
  contributions: GroupOrderContributionTarget[]
): Promise<Record<string, string>> {
  if (typeof prisma.order?.findMany !== 'function') return {};
  const indexed = await prisma.order.findMany({
    where: { txHash },
    select: { orderIdOnChain: true, buyerAddress: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!indexed || indexed.length === 0) return {};

  const mapped: Record<string, string> = {};
  const usedIndices = new Set<number>();
  for (const contribution of contributions) {
    const matchIdx = indexed.findIndex(
      (order, idx) =>
        !usedIndices.has(idx) &&
        order.buyerAddress?.toLowerCase() === contribution.buyerWallet.toLowerCase()
    );
    const matched = matchIdx >= 0 ? indexed[matchIdx] : undefined;
    if (matched) {
      usedIndices.add(matchIdx);
      mapped[contribution.contributionId] = matched.orderIdOnChain;
    }
  }
  return mapped;
}

export async function confirmGroupOrderBatchOnChain(
  txHash: string,
  contributions: GroupOrderContributionTarget[]
): Promise<BatchChainResult> {
  if (!isValidChainTxHash(txHash)) {
    return {
      status: 'FAILED',
      orderIdsByContribution: {},
      error: `Invalid or placeholder transaction hash: ${txHash}`,
    };
  }

  const { rpcUrl } = getChainSettings();
  const server = new rpc.Server(rpcUrl);

  let txResponse: { status?: string; returnValue?: unknown };
  try {
    txResponse = (await server.getTransaction(txHash)) as {
      status?: string;
      returnValue?: unknown;
    };
  } catch (err) {
    return {
      status: 'PENDING_CONFIRMATION',
      txHash,
      orderIdsByContribution: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (txResponse.status === 'NOT_FOUND') {
    return {
      status: 'PENDING_CONFIRMATION',
      txHash,
      orderIdsByContribution: {},
    };
  }

  if (txResponse.status === 'FAILED') {
    return {
      status: 'FAILED',
      txHash,
      orderIdsByContribution: {},
      error: `Chain transaction ${txHash} failed`,
    };
  }

  if (txResponse.status === 'SUCCESS') {
    let orderIds = extractOrderIdsFromReturnValue(txResponse.returnValue, contributions);
    if (Object.keys(orderIds).length < contributions.length) {
      const indexed = await lookupIndexedOrdersForTx(txHash, contributions);
      orderIds = { ...indexed, ...orderIds };
    }

    const allResolved = contributions.every((c) => Boolean(orderIds[c.contributionId]));
    if (!allResolved) {
      return {
        status: 'PENDING_CONFIRMATION',
        txHash,
        orderIdsByContribution: orderIds,
        error: 'Transaction succeeded on chain; waiting for all on-chain order IDs to be verified',
      };
    }

    return {
      status: 'CONFIRMED',
      txHash,
      orderIdsByContribution: orderIds,
    };
  }

  return {
    status: 'PENDING_CONFIRMATION',
    txHash,
    orderIdsByContribution: {},
  };
}

export async function submitGroupOrderBatchOnChain(
  req: BatchChainSubmitRequest
): Promise<BatchChainResult> {
  const pendingContributions = req.contributions.filter((c) => !c.orderIdOnChain);
  if (pendingContributions.length === 0) {
    return {
      status: 'CONFIRMED',
      orderIdsByContribution: {},
    };
  }

  const { rpcUrl, contractId, signerSecret } = getChainSettings();
  const networkPassphrase = getNetworkPassphrase();

  if (req.signedXdr) {
    try {
      const server = new rpc.Server(rpcUrl);
      const tx = TransactionBuilder.fromXDR(req.signedXdr, networkPassphrase);
      const sendRes = (await server.sendTransaction(tx)) as {
        status?: string;
        hash?: string;
        errorResult?: unknown;
      };
      if (sendRes.status === 'ERROR' || !isValidChainTxHash(sendRes.hash)) {
        return {
          status: 'FAILED',
          orderIdsByContribution: {},
          error: `Batch transaction rejected by Soroban RPC (${sendRes.status ?? 'UNKNOWN'})`,
        };
      }
      return await confirmGroupOrderBatchOnChain(sendRes.hash, pendingContributions);
    } catch (err) {
      return {
        status: 'FAILED',
        orderIdsByContribution: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!contractId || !signerSecret) {
    logger.warn(
      '[GroupOrderChain] Chain submission unavailable (missing contract/signer)',
      { groupOrderId: req.groupOrderId }
    );
    return {
      status: 'UNCONFIGURED',
      orderIdsByContribution: {},
      error: 'Chain settlement service is not configured',
    };
  }

  const tokenAddress = resolveTokenContractId(req.currency);
  if (!tokenAddress) {
    logger.warn('[GroupOrderChain] Missing token contract address for group order currency', {
      groupOrderId: req.groupOrderId,
      currency: req.currency,
    });
    return {
      status: 'UNCONFIGURED',
      orderIdsByContribution: {},
      error: `Missing token contract ID for currency ${req.currency}`,
    };
  }

  let signer: Keypair;
  try {
    signer = Keypair.fromSecret(signerSecret);
  } catch (err) {
    return {
      status: 'FAILED',
      orderIdsByContribution: {},
      error: err instanceof Error ? err.message : 'Invalid GROUP_ORDER_SIGNER_SECRET',
    };
  }

  const server = new rpc.Server(rpcUrl);
  const contract = new Contract(contractId);
  const confirmedIds: Record<string, string> = {};
  let lastTxHash: string | undefined;

  for (const contribution of pendingContributions) {
    try {
      const account = await server.getAccount(signer.publicKey());
      const built = new TransactionBuilder(account, {
        fee: '100',
        networkPassphrase,
      })
        .addOperation(
          contract.call(
            'create_order',
            nativeToScVal(contribution.buyerWallet, { type: 'address' }),
            nativeToScVal(req.farmerWallet, { type: 'address' }),
            nativeToScVal(tokenAddress, { type: 'address' }),
            nativeToScVal(toStroops(contribution.amount), { type: 'i128' })
          )
        )
        .setTimeout(30)
        .build();

      const prepared = await server.prepareTransaction(built);
      prepared.sign(signer);
      const sendRes = (await server.sendTransaction(prepared)) as {
        status?: string;
        hash?: string;
      };

      if (sendRes.status === 'ERROR' || !isValidChainTxHash(sendRes.hash)) {
        return {
          status: 'FAILED',
          txHash: lastTxHash,
          orderIdsByContribution: confirmedIds,
          error: `Soroban rejected transaction for contribution ${contribution.contributionId}`,
        };
      }

      lastTxHash = sendRes.hash;
      const confirmed = await confirmGroupOrderBatchOnChain(sendRes.hash, [contribution]);
      if (confirmed.status === 'CONFIRMED') {
        Object.assign(confirmedIds, confirmed.orderIdsByContribution);
        continue;
      }

      if (confirmed.status === 'PENDING_CONFIRMATION') {
        return {
          status: 'PENDING_CONFIRMATION',
          txHash: sendRes.hash,
          orderIdsByContribution: confirmedIds,
        };
      }

      return {
        status: 'FAILED',
        txHash: sendRes.hash,
        orderIdsByContribution: confirmedIds,
        error: confirmed.error,
      };
    } catch (err) {
      return {
        status: 'FAILED',
        txHash: lastTxHash,
        orderIdsByContribution: confirmedIds,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    status: 'CONFIRMED',
    txHash: lastTxHash,
    orderIdsByContribution: confirmedIds,
  };
}
