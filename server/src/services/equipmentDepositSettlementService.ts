import { Contract, Keypair, TransactionBuilder, nativeToScVal, rpc } from '@stellar/stellar-sdk';
import logger from '../config/logger.js';

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015';
const STROOPS_PER_UNIT = 10_000_000n;
const HEX_TX_HASH_RE = /^[0-9a-f]{64}$/i;

export type DepositSettlementAction = 'REFUND' | 'FORFEIT';
export type DepositSettlementChainStatus = 'CONFIRMED' | 'PENDING' | 'FAILED';

export interface EquipmentDepositSettlementRequest {
  rentalId: string;
  action: DepositSettlementAction;
  amount: string;
  currency: string;
  recipientWallet: string;
  escrowOrderId?: string | null;
  txHash?: string | null;
  signedXdr?: string | null;
}

export interface EquipmentDepositSettlementOutcome {
  status: DepositSettlementChainStatus;
  txHash?: string;
  error?: string;
}

function getNetworkPassphrase(): string {
  return process.env.NODE_ENV === 'production' ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE;
}

function getSettlementChainSettings() {
  return {
    rpcUrl: process.env.RPC_URL?.trim() || 'https://soroban-testnet.stellar.org',
    contractId: process.env.CONTRACT_ID?.trim() || '',
    signerSecret:
      process.env.EQUIPMENT_DEPOSIT_SIGNER_SECRET?.trim() ||
      process.env.GROUP_ORDER_SIGNER_SECRET?.trim() ||
      '',
  };
}

function resolveTokenContractId(currency: string): string {
  const upper = currency.trim().toUpperCase();
  const specific = process.env[`${upper}_TOKEN_CONTRACT_ID`]?.trim();
  if (specific) return specific;
  return process.env.TOKEN_CONTRACT_ID?.trim() || '';
}

export function isValidSettlementTxHash(txHash: string | null | undefined): txHash is string {
  if (!txHash) return false;
  return HEX_TX_HASH_RE.test(txHash.trim());
}

export function toDepositStroops(amount: string): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid deposit amount: ${amount}`);
  }
  const [whole, frac = ''] = trimmed.split('.');
  if (frac.length > 7) {
    throw new Error(
      `Deposit amount exceeds maximum precision of 7 decimal places: ${amount}`,
    );
  }
  const paddedFrac = frac.padEnd(7, '0').slice(0, 7);
  return BigInt(whole ?? '0') * STROOPS_PER_UNIT + BigInt(paddedFrac);
}

/**
 * Verifies a Stellar/Soroban transaction hash on chain.
 * Only returns CONFIRMED when Soroban RPC reports SUCCESS.
 */
export async function confirmEquipmentDepositSettlementOnChain(
  txHash: string
): Promise<EquipmentDepositSettlementOutcome> {
  const normalizedHash = txHash.trim();
  if (!isValidSettlementTxHash(normalizedHash)) {
    return {
      status: 'FAILED',
      error: `Invalid settlement transaction hash: ${txHash}`,
    };
  }

  const { rpcUrl } = getSettlementChainSettings();
  const server = new rpc.Server(rpcUrl);

  let txResponse: { status?: string };
  try {
    txResponse = (await server.getTransaction(normalizedHash)) as { status?: string };
  } catch (err) {
    return {
      status: 'PENDING',
      txHash: normalizedHash,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (txResponse.status === 'SUCCESS') {
    return {
      status: 'CONFIRMED',
      txHash: normalizedHash,
    };
  }

  if (txResponse.status === 'FAILED') {
    return {
      status: 'FAILED',
      txHash: normalizedHash,
      error: `Settlement transaction ${normalizedHash} failed on chain`,
    };
  }

  // NOT_FOUND or any intermediate status remains PENDING until finalized on chain.
  return {
    status: 'PENDING',
    txHash: normalizedHash,
  };
}

/**
 * Settles an equipment rental deposit refund or forfeit via Soroban escrow / token transfer,
 * or verifies a caller-provided transaction hash or signed XDR.
 * Never claims CONFIRMED without on-chain confirmation and a valid transaction hash.
 */
export async function settleEquipmentDepositOnChain(
  req: EquipmentDepositSettlementRequest
): Promise<EquipmentDepositSettlementOutcome> {
  if (req.txHash?.trim()) {
    return confirmEquipmentDepositSettlementOnChain(req.txHash);
  }

  const { rpcUrl, contractId, signerSecret } = getSettlementChainSettings();
  const networkPassphrase = getNetworkPassphrase();

  if (req.signedXdr?.trim()) {
    try {
      const server = new rpc.Server(rpcUrl);
      const tx = TransactionBuilder.fromXDR(req.signedXdr.trim(), networkPassphrase);
      const sendRes = (await server.sendTransaction(tx)) as {
        status?: string;
        hash?: string;
      };
      if (sendRes.status === 'ERROR' || !isValidSettlementTxHash(sendRes.hash)) {
        return {
          status: 'FAILED',
          error: `Deposit settlement transaction rejected by Soroban RPC (${sendRes.status ?? 'UNKNOWN'})`,
        };
      }
      return confirmEquipmentDepositSettlementOnChain(sendRes.hash);
    } catch (err) {
      return {
        status: 'FAILED',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!signerSecret) {
    logger.warn('[EquipmentDeposit] Settlement signer not configured', {
      rentalId: req.rentalId,
      action: req.action,
    });
    return {
      status: 'FAILED',
      error:
        'Equipment deposit settlement is not configured; provide a verified txHash or signedXdr, or configure on-chain settlement credentials',
    };
  }

  let signer: Keypair;
  try {
    signer = Keypair.fromSecret(signerSecret);
  } catch (err) {
    return {
      status: 'FAILED',
      error: err instanceof Error ? err.message : 'Invalid equipment deposit signer secret',
    };
  }

  const useEscrowContract = Boolean(req.escrowOrderId?.trim() && contractId);
  const tokenContractId = resolveTokenContractId(req.currency);

  if (!useEscrowContract && !tokenContractId) {
    logger.warn('[EquipmentDeposit] Missing escrow or token contract ID for settlement', {
      rentalId: req.rentalId,
      currency: req.currency,
      action: req.action,
    });
    return {
      status: 'FAILED',
      error: `Missing contract configuration for ${req.currency} deposit settlement`,
    };
  }

  try {
    const server = new rpc.Server(rpcUrl);
    const account = await server.getAccount(signer.publicKey());

    const operation = useEscrowContract
      ? new Contract(contractId).call(
          req.action === 'REFUND' ? 'cancel_order' : 'confirm_receipt',
          nativeToScVal(signer.publicKey(), { type: 'address' }),
          nativeToScVal(BigInt(req.escrowOrderId!.trim()), { type: 'u64' })
        )
      : new Contract(tokenContractId).call(
          'transfer',
          nativeToScVal(signer.publicKey(), { type: 'address' }),
          nativeToScVal(req.recipientWallet, { type: 'address' }),
          nativeToScVal(toDepositStroops(req.amount), { type: 'i128' })
        );

    const built = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    const prepared = await server.prepareTransaction(built);
    prepared.sign(signer);

    const sendRes = (await server.sendTransaction(prepared)) as {
      status?: string;
      hash?: string;
    };

    if (sendRes.status === 'ERROR' || !isValidSettlementTxHash(sendRes.hash)) {
      return {
        status: 'FAILED',
        error: `Soroban RPC rejected deposit ${req.action.toLowerCase()} transaction (${sendRes.status ?? 'UNKNOWN'})`,
      };
    }

    return confirmEquipmentDepositSettlementOnChain(sendRes.hash);
  } catch (err) {
    return {
      status: 'FAILED',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
