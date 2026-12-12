import {
  BuiltinByteString,
  ConStr,
  Data,
  Integer,
  List,
  mConStr0,
  mConStr1,
  PlutusData,
  resolveSlotNo,
} from "@meshsdk/common";
import {
  deserializeDatum,
  IEvaluator,
  IFetcher,
  ISubmitter,
  MeshTxBuilder,
  resolveScriptHash,
  serializePlutusScript,
  UTxO,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Treasury contract: a multisig
// wallet with a per-period spend limit (see ../../spec/treasury.md). This
// module has no Node-only dependencies (no `fs`), so it is safe to import in
// a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the contract always knows its validator —
// consumers never supply it.

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Treasury state, mirroring the on-chain `TreasuryDatum`. Times are POSIX ms. */
export type TreasuryDatum = {
  /** Hex verification-key hashes allowed to approve spends. */
  signers: string[];
  /** How many of `signers` must sign any spend or close. */
  threshold: number;
  /** Maximum lovelace that may leave the wallet per window. */
  limit: bigint;
  /** Window length in milliseconds. */
  windowLength: bigint;
  /** POSIX ms anchor of the current window. */
  windowStart: bigint;
  /** Lovelace already spent inside the current window. */
  spent: bigint;
};

/** Configuration for creating a treasury (everything except the accounting). */
export type TreasuryConfig = {
  signers: string[];
  threshold: number;
  limit: bigint;
  windowLength: bigint;
};

// Aiken prefixes validator titles with their module name, e.g.
// "treasury.treasury.spend". We match on the "<validator>.<purpose>" suffix
// so the lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The compiled treasury validator bundled at build time. Throws if none was
 * bundled — build the on-chain component and run the off-chain `just build`.
 */
export function getBundledTreasuryScript(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain " +
        "component (its `just build` writes ../blueprint/plutus.json), then " +
        "run the off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "treasury.spend");
}

/**
 * Encode a treasury datum as Mesh `Data` (the form txOutInlineDatumValue
 * accepts): constructor 0, fields [signers, threshold, limit,
 * window_length, window_start, spent]; byte strings hex, integers bigint.
 */
export function datumToData(datum: TreasuryDatum): Data {
  return {
    alternative: 0,
    fields: [
      datum.signers,
      BigInt(datum.threshold),
      datum.limit,
      datum.windowLength,
      datum.windowStart,
      datum.spent,
    ],
  };
}

/** Decode Plutus Data back into a treasury datum. Throws on a shape mismatch. */
export function dataToDatum(data: PlutusData): TreasuryDatum {
  const conStr = data as ConStr;
  if (Number(conStr.constructor) !== 0 || conStr.fields.length !== 6) {
    throw new Error("Not a TreasuryDatum: expected constructor 0 with 6 fields");
  }
  const [signers, threshold, limit, windowLength, windowStart, spent] =
    conStr.fields as [List, Integer, Integer, Integer, Integer, Integer];
  return {
    signers: signers.list.map((s) => (s as BuiltinByteString).bytes),
    threshold: Number(threshold.int),
    limit: BigInt(limit.int),
    windowLength: BigInt(windowLength.int),
    windowStart: BigInt(windowStart.int),
    spent: BigInt(spent.int),
  };
}

/** Decode the inline datum of a treasury UTxO. */
export function datumFromUtxo(utxo: UTxO): TreasuryDatum {
  if (utxo.output.plutusData === undefined) {
    throw new Error("UTxO has no inline datum — not a treasury UTxO");
  }
  return dataToDatum(deserializeDatum<ConStr>(utxo.output.plutusData));
}

/** Redeemer for a spend of `amount` lovelace. */
export function spendRedeemer(amount: bigint): Data {
  return mConStr0([amount]);
}

/** Redeemer for closing (draining) the wallet. */
export function closeRedeemer(): Data {
  return mConStr1([]);
}

/**
 * Validate a treasury configuration the way the validator will judge it.
 * Returns a list of problems; empty means the config is usable. The
 * validator itself rejects malformed datums at spend time, which would lock
 * funds until `Close`, so builders refuse to create them.
 */
export function validateConfig(config: TreasuryConfig): string[] {
  const problems: string[] = [];
  if (config.signers.length === 0) problems.push("at least one signer is required");
  if (new Set(config.signers).size !== config.signers.length)
    problems.push("signers must not contain duplicates");
  for (const signer of config.signers) {
    if (!/^[0-9a-fA-F]{56}$/.test(signer))
      problems.push(`signer "${signer}" is not a 28-byte hex key hash`);
  }
  if (config.threshold < 1) problems.push("threshold must be at least 1");
  if (config.threshold > config.signers.length)
    problems.push("threshold must not exceed the number of signers");
  if (config.limit <= 0n) problems.push("limit must be positive");
  if (config.windowLength <= 0n) problems.push("windowLength must be positive");
  return problems;
}

/**
 * Roll the accounting window forward to `nowMs`, mirroring the validator:
 * whole elapsed windows reset the spent amount and move the anchor.
 */
export function rollWindow(
  datum: TreasuryDatum,
  nowMs: bigint,
): { windowStart: bigint; spentBefore: bigint; windowEnd: bigint } {
  if (nowMs < datum.windowStart) {
    return {
      windowStart: datum.windowStart,
      spentBefore: datum.spent,
      windowEnd: datum.windowStart + datum.windowLength,
    };
  }
  const elapsed = (nowMs - datum.windowStart) / datum.windowLength;
  const windowStart = datum.windowStart + elapsed * datum.windowLength;
  return {
    windowStart,
    spentBefore: elapsed > 0n ? 0n : datum.spent,
    windowEnd: windowStart + datum.windowLength,
  };
}

/** Lovelace that may still leave the wallet in the current window. */
export function remainingLimit(datum: TreasuryDatum, nowMs: bigint): bigint {
  const { spentBefore } = rollWindow(datum, nowMs);
  const remaining = datum.limit - spentBefore;
  return remaining > 0n ? remaining : 0n;
}

/**
 * Minimal wallet surface the contract needs. Both MeshWallet (backend) and
 * BrowserWallet (frontend) satisfy this structurally, so the library is not
 * tied to a particular wallet implementation.
 */
export interface TreasuryWallet {
  getUtxos(): Promise<UTxO[]>;
  getCollateral(): Promise<UTxO[]>;
  getChangeAddress(): Promise<string>;
  signTx(unsignedTx: string, partialSign?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
}

export type TreasuryContractInput = {
  /** Reads chain state (UTxOs). A provider such as KoiosProvider works. */
  fetcher: IFetcher;
  /** Submits signed transactions. */
  submitter: ISubmitter;
  /**
   * Computes Plutus script execution units. Required for the on-chain script
   * to balance correctly. Defaults to the `submitter` when it also
   * implements `IEvaluator` (Koios/Blockfrost/Yaci providers do).
   */
  evaluator?: IEvaluator;
  /** The wallet that funds creation and provides collateral. */
  wallet: TreasuryWallet;
  /** 0 for testnets (preview/preprod), 1 for mainnet. */
  networkId: number;
  /** Network name for slot conversion ("preview" | "preprod" | "mainnet"). */
  network: "preview" | "preprod" | "mainnet";
};

export class TreasuryContract {
  private readonly fetcher: IFetcher;
  private readonly submitter: ISubmitter;
  private readonly evaluator?: IEvaluator;
  private readonly wallet: TreasuryWallet;
  private readonly networkId: number;
  private readonly network: "preview" | "preprod" | "mainnet";
  private readonly compiledCode: string;

  constructor(input: TreasuryContractInput) {
    this.fetcher = input.fetcher;
    this.submitter = input.submitter;
    this.evaluator =
      input.evaluator ??
      (input.submitter != null &&
      typeof (input.submitter as { evaluateTx?: unknown }).evaluateTx ===
        "function"
        ? (input.submitter as unknown as IEvaluator)
        : undefined);
    this.wallet = input.wallet;
    this.networkId = input.networkId;
    this.network = input.network;
    this.compiledCode = getBundledTreasuryScript();
  }

  /** A fresh transaction builder. One builder builds one transaction. */
  async newTxBuilder(): Promise<MeshTxBuilder> {
    // The script-integrity hash must use this chain's current cost models.
    // Fetch explicitly so a provider failure cannot silently fall back to
    // SDK constants that may disagree with the active protocol parameters.
    const costModels = await this.fetcher.fetchCostModels();
    const builder = new MeshTxBuilder({
      fetcher: this.fetcher,
      submitter: this.submitter,
      evaluator: this.evaluator,
    });
    builder.setCostModels(costModels);
    return builder;
  }

  /** Script hash of the treasury validator (same for every wallet). */
  scriptHash(): string {
    return resolveScriptHash(this.compiledCode, LANGUAGE_VERSION);
  }

  /** Bech32 script address holding treasury UTxOs on this network. */
  scriptAddress(): string {
    return serializePlutusScript(
      { code: this.compiledCode, version: LANGUAGE_VERSION },
      undefined,
      this.networkId,
    ).address;
  }

  private async getWalletInfoForTx(): Promise<{
    utxos: UTxO[];
    walletAddress: string;
    collateral: UTxO;
  }> {
    const utxos = await this.wallet.getUtxos();
    const collateral = (await this.wallet.getCollateral())[0];
    const walletAddress = await this.wallet.getChangeAddress();
    if (utxos.length === 0) throw new Error("No UTxOs found in wallet");
    if (collateral === undefined)
      throw new Error("No collateral UTxO found in wallet");
    return { utxos, walletAddress, collateral };
  }

  /**
   * Build a transaction creating a treasury: locks `lovelace` at the script
   * address under a fresh datum. The window anchor is set one minute in the
   * past so the first spend's validity start is never before it. Returns the
   * UNSIGNED transaction hex.
   */
  createTreasury = async (
    lovelace: bigint,
    config: TreasuryConfig,
    nowMs: bigint = BigInt(Date.now()),
  ): Promise<string> => {
    const problems = validateConfig(config);
    if (problems.length > 0) {
      throw new Error(`Invalid treasury config: ${problems.join("; ")}`);
    }
    if (lovelace <= 0n) throw new Error("lovelace must be positive");

    const datum: TreasuryDatum = {
      ...config,
      windowStart: nowMs - 60_000n,
      spent: 0n,
    };

    const { utxos, walletAddress, collateral } = await this.getWalletInfoForTx();
    const builder = await this.newTxBuilder();
    return builder
      .txOut(this.scriptAddress(), [
        { unit: "lovelace", quantity: lovelace.toString() },
      ])
      .txOutInlineDatumValue(datumToData(datum))
      .changeAddress(walletAddress)
      .txInCollateral(
        collateral.input.txHash,
        collateral.input.outputIndex,
        collateral.output.amount,
        collateral.output.address,
      )
      .selectUtxosFrom(utxos)
      .complete();
  };

  /**
   * Build a spend transaction: pays `amount` lovelace from the treasury UTxO
   * to `recipientAddress` and returns the remainder under the updated datum.
   * `approvingSigners` are the key hashes that will sign; the validator
   * requires at least `threshold` of the datum signers among them. Each
   * approving signer must sign the returned unsigned transaction (partial
   * signing) before submission. Throws before building if the amount exceeds
   * the remaining window limit or the balance.
   */
  spendTreasury = async (params: {
    treasuryUtxo: UTxO;
    amount: bigint;
    recipientAddress: string;
    approvingSigners: string[];
    nowMs?: bigint;
  }): Promise<string> => {
    const nowMs = params.nowMs ?? BigInt(Date.now());
    const datum = datumFromUtxo(params.treasuryUtxo);
    const balance = BigInt(
      params.treasuryUtxo.output.amount.find((a) => a.unit === "lovelace")
        ?.quantity ?? "0",
    );
    const { windowStart, spentBefore, windowEnd } = rollWindow(datum, nowMs);

    if (params.amount <= 0n) throw new Error("amount must be positive");
    if (params.amount >= balance)
      throw new Error(
        `amount ${params.amount} must be less than the treasury balance ${balance} (use close to drain)`,
      );
    if (spentBefore + params.amount > datum.limit) {
      throw new Error(
        `amount ${params.amount} exceeds the remaining window limit ` +
          `${datum.limit - spentBefore} of ${datum.limit} lovelace`,
      );
    }
    const approving = params.approvingSigners.filter((s) =>
      datum.signers.includes(s),
    );
    if (approving.length < datum.threshold) {
      throw new Error(
        `need at least ${datum.threshold} approving signers from the datum, got ${approving.length}`,
      );
    }

    const nextDatum: TreasuryDatum = {
      ...datum,
      windowStart,
      spent: spentBefore + params.amount,
    };

    const { utxos, walletAddress, collateral } = await this.getWalletInfoForTx();
    const builder = await this.newTxBuilder();
    builder
      .spendingPlutusScript(LANGUAGE_VERSION)
      .txIn(
        params.treasuryUtxo.input.txHash,
        params.treasuryUtxo.input.outputIndex,
        params.treasuryUtxo.output.amount,
        params.treasuryUtxo.output.address,
      )
      .spendingReferenceTxInInlineDatumPresent()
      .spendingReferenceTxInRedeemerValue(spendRedeemer(params.amount))
      .txInScript(this.compiledCode)
      .txOut(params.recipientAddress, [
        { unit: "lovelace", quantity: params.amount.toString() },
      ])
      .txOut(this.scriptAddress(), [
        { unit: "lovelace", quantity: (balance - params.amount).toString() },
      ])
      .txOutInlineDatumValue(datumToData(nextDatum))
      // Bounded validity inside the accounting window, as the validator
      // requires: start no earlier than the window anchor, end by window end.
      .invalidBefore(
        Number(
          resolveSlotNo(
            this.network,
            Number(nowMs > windowStart ? nowMs : windowStart),
          ),
        ),
      )
      .invalidHereafter(Number(resolveSlotNo(this.network, Number(windowEnd))))
      .changeAddress(walletAddress)
      .txInCollateral(
        collateral.input.txHash,
        collateral.input.outputIndex,
        collateral.output.amount,
        collateral.output.address,
      )
      .selectUtxosFrom(utxos);
    for (const signer of approving) builder.requiredSignerHash(signer);
    return builder.complete();
  };

  /**
   * Build a close transaction draining the treasury UTxO to
   * `destinationAddress` (minus the transaction fee). Needs threshold
   * signatures, like a spend, but ignores the spend limit.
   */
  closeTreasury = async (params: {
    treasuryUtxo: UTxO;
    destinationAddress: string;
    approvingSigners: string[];
  }): Promise<string> => {
    const datum = datumFromUtxo(params.treasuryUtxo);
    const approving = params.approvingSigners.filter((s) =>
      datum.signers.includes(s),
    );
    if (approving.length < datum.threshold) {
      throw new Error(
        `need at least ${datum.threshold} approving signers from the datum, got ${approving.length}`,
      );
    }

    const { utxos, collateral } = await this.getWalletInfoForTx();
    const builder = await this.newTxBuilder();
    builder
      .spendingPlutusScript(LANGUAGE_VERSION)
      .txIn(
        params.treasuryUtxo.input.txHash,
        params.treasuryUtxo.input.outputIndex,
        params.treasuryUtxo.output.amount,
        params.treasuryUtxo.output.address,
      )
      .spendingReferenceTxInInlineDatumPresent()
      .spendingReferenceTxInRedeemerValue(closeRedeemer())
      .txInScript(this.compiledCode)
      .changeAddress(params.destinationAddress)
      .txInCollateral(
        collateral.input.txHash,
        collateral.input.outputIndex,
        collateral.output.amount,
        collateral.output.address,
      )
      .selectUtxosFrom(utxos);
    for (const signer of approving) builder.requiredSignerHash(signer);
    return builder.complete();
  };

  /** Find the treasury UTxO produced by a create/spend transaction. */
  getTreasuryUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.fetcher.fetchUTxOs(txHash);
    const address = this.scriptAddress();
    return utxos.find((u) => u.output.address === address);
  };

  /**
   * Sign an unsigned transaction with the wallet and submit it. For a
   * threshold above 1, collect the other signers' partial signatures on the
   * same transaction hex first, then submit the fully signed transaction.
   */
  signAndSubmit = async (unsignedTx: string): Promise<string> => {
    const signedTx = await this.wallet.signTx(unsignedTx, true);
    return this.submitter.submitTx(signedTx);
  };
}
