import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  KoiosProvider,
  MeshWallet,
  YaciProvider,
} from "@meshsdk/core";

import { TreasuryContract } from "./contract.js";
import { YaciProvider as CompatibleYaciProvider } from "./yaci-provider.js";

// Node-only helpers: reading configuration from the environment and wiring up a
// provider + wallet. Importing this in a browser bundle would pull in `node:fs`
// (via dotenv); frontends import the package root ("." → ./contract), which
// already carries the bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam — this code never names the tool that wrote it:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key needed,
//     and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • BLOCKFROST_PROJECT_ID set → Blockfrost with that project id.
//   • Neither → Koios public API for the configured network. Keyless (an
//     optional KOIOS_TOKEN raises rate limits), which is what makes
//     `just frontend` work against preprod with zero setup.
export type ChainProvider = BlockfrostProvider | KoiosProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; projectId: string }
  | { kind: "koios"; network: Network; token: string };

export type TreasuryEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  /** Signing wallet words, when MNEMONIC is set. Read-only use needs none. */
  mnemonic?: string[];
};

export type EnvResult =
  | { ok: true; env: TreasuryEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection
 * details, and the gitignored `.env.local` for secrets) without overriding
 * anything already set in `process.env`.
 *
 * CARDANO_NETWORK is optional (preview | preprod | mainnet; default
 * preprod). MNEMONIC is only required for commands that sign; read-only
 * commands (status / frontend) work without it.
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preprod") as Network;
  const mnemonicRaw = (process.env.MNEMONIC ?? "").trim();
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL) wins, then an explicit
  // Blockfrost key, then keyless Koios.
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if ((process.env.BLOCKFROST_PROJECT_ID ?? "").trim()) {
    provider = {
      kind: "blockfrost",
      projectId: process.env.BLOCKFROST_PROJECT_ID!.trim(),
    };
  } else {
    provider = {
      kind: "koios",
      network,
      token: (process.env.KOIOS_TOKEN ?? "").trim(),
    };
  }

  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw ? mnemonicRaw.split(/\s+/) : undefined,
    },
  };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    // Two-arg form wires up the faucet/topup admin API when available.
    return config.adminUrl
      ? new CompatibleYaciProvider(config.url, config.adminUrl)
      : new CompatibleYaciProvider(config.url);
  }
  if (config.kind === "blockfrost") {
    return new BlockfrostProvider(config.projectId);
  }
  // Koios names its mainnet instance "api".
  const koiosNetwork = config.network === "mainnet" ? "api" : config.network;
  return new KoiosProvider(koiosNetwork, config.token);
}

/**
 * Wire up a provider (per the environment), a mnemonic-backed MeshWallet,
 * and a TreasuryContract. Throws when no MNEMONIC is configured — signing
 * commands need one; read-only commands use `createProvider` directly.
 */
export async function createTreasuryContractFromEnv(options: {
  env: TreasuryEnv;
}): Promise<{
  contract: TreasuryContract;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env } = options;
  if (env.mnemonic === undefined) {
    throw new Error(
      "MNEMONIC is not set. Signing commands need a wallet; put MNEMONIC " +
        "in off-chain/.env.local (see .env.example).",
    );
  }
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();

  const contract = new TreasuryContract({
    fetcher: provider,
    submitter: provider,
    wallet,
    networkId: env.networkId,
    network: env.network,
  });

  return { contract, wallet, provider };
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op elsewhere (use a pre-funded wallet
 * there). Requires YACI_ADMIN_URL to have been published to ../.env by the
 * devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
