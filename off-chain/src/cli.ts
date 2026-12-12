import { deserializeAddress, UTxO } from "@meshsdk/core";

import {
  datumFromUtxo,
  getBundledTreasuryScript,
  hasBundledBlueprint,
  remainingLimit,
  rollWindow,
  TreasuryContract,
} from "./contract.js";
import {
  createProvider,
  createTreasuryContractFromEnv,
  loadEnv,
  topupOnDevnet,
  TreasuryEnv,
} from "./node.js";
import {
  buildVestingLockTx,
  contributorVestingDatum,
  vestingAddress,
} from "./vesting.js";

// Runnable entry point: `just frontend` (read-only status against the
// configured network, preprod by default) and the signing commands. It
// submits real transactions when the blueprint is bundled and MNEMONIC is
// set, and degrades to guidance otherwise. The blueprint is bundled from
// ../blueprint/plutus.json before this runs (the npm "pre" hooks call
// scripts/bundle-blueprint.mjs).
//
//   npm start                                   # status (read-only)
//   npx tsx src/cli.ts status [txHash#index]    # status + treasury state
//   npx tsx src/cli.ts wallet                   # wallet address + key hash
//   npx tsx src/cli.ts create <lovelace> <threshold> <limitLovelace>
//                             <windowDays> <signerVkh,signerVkh,...>
//   npx tsx src/cli.ts spend <txHash#index> <amountLovelace>
//                            <recipientAddress> <approverVkh,...>
//   npx tsx src/cli.ts close <txHash#index> <destinationAddress>
//                            <approverVkh,...>
//   npx tsx src/cli.ts vest <beneficiaryVkh> <lovelace> <startInDays>
//                           <durationDays>

const DAY_MS = 86_400_000n;

function ada(lovelace: bigint): string {
  return `${Number(lovelace) / 1_000_000} ADA (${lovelace} lovelace)`;
}

function parseUtxoRef(ref: string): { txHash: string; outputIndex: number } {
  const [txHash, index] = ref.split("#");
  if (txHash === undefined || index === undefined || Number.isNaN(Number(index))) {
    throw new Error(`Expected a UTxO reference as <txHash>#<index>, got "${ref}"`);
  }
  return { txHash, outputIndex: Number(index) };
}

async function fetchUtxo(env: TreasuryEnv, ref: string): Promise<UTxO> {
  const provider = createProvider(env.provider);
  const { txHash, outputIndex } = parseUtxoRef(ref);
  const utxos = await provider.fetchUTxOs(txHash);
  const utxo = utxos.find((u) => u.input.outputIndex === outputIndex);
  if (utxo === undefined) throw new Error(`UTxO ${ref} not found on ${env.network}`);
  return utxo;
}

function requireBlueprint(): void {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build the on-chain component first:  " +
        "just -f ../on-chain/Justfile build",
    );
  }
}

function requireEnv(): TreasuryEnv {
  requireBlueprint();
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

/** Read-only status: the `just frontend` view. Needs no wallet or keys. */
async function status(refArg?: string): Promise<void> {
  requireBlueprint();
  const env = requireEnv();
  const script = getBundledTreasuryScript();
  // Address derivation is pure; a throwaway wallet surface is enough.
  const contract = new TreasuryContract({
    fetcher: undefined as never,
    submitter: undefined as never,
    wallet: undefined as never,
    networkId: env.networkId,
    network: env.network,
  });

  console.log("Treasury — multisig wallet with a per-period spend limit");
  console.log(`  network:          ${env.network}`);
  console.log(`  provider:         ${env.provider.kind}`);
  console.log(`  validator:        ${script.length} hex chars (Plutus V3)`);
  console.log(`  script hash:      ${contract.scriptHash()}`);
  console.log(`  treasury address: ${contract.scriptAddress()}`);
  console.log(`  vesting address:  ${vestingAddress(env.networkId)} (ContractsLibrary)`);

  const ref = refArg ?? process.env.TREASURY_UTXO;
  if (ref === undefined || ref === "") {
    console.log("");
    console.log("Pass a treasury UTxO reference to see its state:");
    console.log("  just frontend <txHash>#<index>");
    console.log("Create one with:");
    console.log(
      "  npx tsx src/cli.ts create <lovelace> <threshold> <limitLovelace> <windowDays> <signerVkh,...>",
    );
    return;
  }

  const utxo = await fetchUtxo(env, ref);
  const datum = datumFromUtxo(utxo);
  const balance = BigInt(
    utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
  );
  const now = BigInt(Date.now());
  const { windowEnd, spentBefore } = rollWindow(datum, now);
  console.log("");
  console.log(`Treasury UTxO ${ref}`);
  console.log(`  balance:     ${ada(balance)}`);
  console.log(`  signers:     ${datum.signers.join(", ")}`);
  console.log(`  threshold:   ${datum.threshold} of ${datum.signers.length}`);
  console.log(
    `  window:      ${Number(datum.windowLength) / 86_400_000} days, ends ${new Date(Number(windowEnd)).toISOString()}`,
  );
  console.log(`  spent:       ${ada(spentBefore)} of ${ada(datum.limit)} limit`);
  console.log(`  remaining:   ${ada(remainingLimit(datum, now))} this window`);
}

async function walletInfo(): Promise<void> {
  const env = requireEnv();
  const { wallet } = await createTreasuryContractFromEnv({ env });
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  console.log(`  address:         ${address}`);
  console.log(`  payment key hash: ${pubKeyHash}`);
  console.log("Use the key hash as a signer when creating a treasury.");
}

async function create(args: string[]): Promise<void> {
  const [lovelace, threshold, limit, windowDays, signers] = args;
  if (signers === undefined) {
    throw new Error(
      "usage: create <lovelace> <threshold> <limitLovelace> <windowDays> <signerVkh,...>",
    );
  }
  const env = requireEnv();
  const { contract, wallet, provider } = await createTreasuryContractFromEnv({
    env,
  });
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const unsignedTx = await contract.createTreasury(BigInt(lovelace!), {
    signers: signers.split(",").map((s) => s.trim()),
    threshold: Number(threshold),
    limit: BigInt(limit!),
    windowLength: BigInt(windowDays!) * DAY_MS,
  });
  const txHash = await contract.signAndSubmit(unsignedTx);
  console.log("Treasury created.");
  console.log(`  tx:      ${txHash}`);
  console.log(`  address: ${contract.scriptAddress()}`);
  console.log("Find the treasury UTxO in that transaction, then:");
  console.log(`  just frontend ${txHash}#<index>`);
}

async function spend(args: string[]): Promise<void> {
  const [ref, amount, recipient, approvers] = args;
  if (approvers === undefined) {
    throw new Error(
      "usage: spend <txHash#index> <amountLovelace> <recipientAddress> <approverVkh,...>",
    );
  }
  const env = requireEnv();
  const { contract } = await createTreasuryContractFromEnv({ env });
  const treasuryUtxo = await fetchUtxo(env, ref!);
  const unsignedTx = await contract.spendTreasury({
    treasuryUtxo,
    amount: BigInt(amount!),
    recipientAddress: recipient!,
    approvingSigners: approvers.split(",").map((s) => s.trim()),
  });
  const txHash = await contract.signAndSubmit(unsignedTx);
  console.log("Spend submitted.");
  console.log(`  tx: ${txHash}`);
  console.log(
    "If the threshold is above 1, the other approving signers must add " +
      "their signatures to the same transaction before it can confirm.",
  );
}

async function close(args: string[]): Promise<void> {
  const [ref, destination, approvers] = args;
  if (approvers === undefined) {
    throw new Error(
      "usage: close <txHash#index> <destinationAddress> <approverVkh,...>",
    );
  }
  const env = requireEnv();
  const { contract } = await createTreasuryContractFromEnv({ env });
  const treasuryUtxo = await fetchUtxo(env, ref!);
  const unsignedTx = await contract.closeTreasury({
    treasuryUtxo,
    destinationAddress: destination!,
    approvingSigners: approvers.split(",").map((s) => s.trim()),
  });
  const txHash = await contract.signAndSubmit(unsignedTx);
  console.log("Close submitted.");
  console.log(`  tx: ${txHash}`);
}

async function vest(args: string[]): Promise<void> {
  const [beneficiary, lovelace, startInDays, durationDays] = args;
  if (durationDays === undefined) {
    throw new Error(
      "usage: vest <beneficiaryVkh> <lovelace> <startInDays> <durationDays>",
    );
  }
  const env = requireEnv();
  const { contract, wallet, provider } = await createTreasuryContractFromEnv({
    env,
  });
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const { pubKeyHash } = deserializeAddress(address);
  const now = Date.now();
  const startMs = now + Number(startInDays) * 86_400_000;
  const endMs = startMs + Number(durationDays) * 86_400_000;
  const datum = contributorVestingDatum({
    beneficiaryKeyHash: beneficiary!,
    lockerKeyHash: pubKeyHash,
    lovelace: BigInt(lovelace!),
    startMs,
    endMs,
    // Locker may recover leftovers 30 days after the schedule ends.
    recoveryMs: endMs + 30 * 86_400_000,
  });
  const unsignedTx = await buildVestingLockTx({
    txBuilder: await contract.newTxBuilder(),
    datum,
    utxos: await wallet.getUtxos(),
    changeAddress: address,
    networkId: env.networkId,
  });
  const txHash = await contract.signAndSubmit(unsignedTx);
  console.log("Contributor vesting locked (ContractsLibrary linear vesting).");
  console.log(`  tx:      ${txHash}`);
  console.log(`  address: ${vestingAddress(env.networkId)}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      await status(args[0]);
      break;
    case "wallet":
      await walletInfo();
      break;
    case "create":
      await create(args);
      break;
    case "spend":
      await spend(args);
      break;
    case "close":
      await close(args);
      break;
    case "vest":
      await vest(args);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | wallet | create | spend | close | vest`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
