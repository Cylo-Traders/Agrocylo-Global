import { getStellarEnv } from "./networkConfig";

/** Returns the network-specific Stellar Expert URL for a transaction. */
export function transactionExplorerUrl(txHash: string): string {
  const network = getStellarEnv();
  const path = network === "mainnet" ? "public" : "testnet";
  return `https://stellar.expert/explorer/${path}/tx/${encodeURIComponent(txHash)}`;
}
