import {
  buildLockTx,
  vestedQuantity,
  vestingScriptAddress,
  type VestingDatum,
} from "@contracts-library/meshjs";
import { MeshTxBuilder, UTxO } from "@meshsdk/core";

// Contributor vesting, composed from ContractsLibrary
// (@contracts-library/meshjs, linear vesting module) rather than hand-rolled:
// the treasury (see contract.ts) is where a team holds its funds under a
// multisig + spend-limit guardrail, and payouts to contributors are locked
// into the library's audited-shape linear vesting contract, which releases
// them to the beneficiary over time and lets the locker recover whatever is
// left after the recovery time.
//
// This module is a thin, honest wrapper: the validator, datum format, and
// transaction builders are the library's; we only shape the inputs for our
// use case (ada-only contributor payouts) and expose the schedule math for
// display. Pinned to @contracts-library/meshjs@0.1.0, the release whose
// peer range matches the MeshJS 1.9 stack cardano-init scaffolds (0.2.0
// requires MeshJS 2.x).

export type { VestingDatum };

/** Bech32 address of the library vesting script (0 = testnet, 1 = mainnet). */
export function vestingAddress(networkId: number): string {
  return vestingScriptAddress(networkId);
}

export type ContributorVestingParams = {
  /** Verification-key hash (hex) of the contributor who can claim. */
  beneficiaryKeyHash: string;
  /** Verification-key hash (hex) of the locker (the treasury team). */
  lockerKeyHash: string;
  /** Total lovelace to vest. */
  lovelace: bigint;
  /** POSIX ms when claiming may start. */
  startMs: number;
  /** POSIX ms when the full amount has vested. */
  endMs: number;
  /** POSIX ms after which the locker may recover the remainder (> endMs). */
  recoveryMs: number;
};

/** Build the library vesting datum for an ada-only contributor payout. */
export function contributorVestingDatum(
  params: ContributorVestingParams,
): VestingDatum {
  if (params.lovelace <= 0n) throw new Error("lovelace must be positive");
  if (params.endMs <= params.startMs)
    throw new Error("endMs must be after startMs");
  if (params.recoveryMs <= params.endMs)
    throw new Error("recoveryMs must be after endMs");
  return {
    beneficiary: { kind: "key", hash: params.beneficiaryKeyHash },
    locker: { kind: "key", hash: params.lockerKeyHash },
    vesting: [{ policyId: "", assetName: "", total: params.lovelace }],
    startTime: params.startMs,
    endTime: params.endMs,
    recoveryTime: params.recoveryMs,
  };
}

/** Lovelace the beneficiary may claim at `nowMs` under this schedule. */
export function vestedLovelace(datum: VestingDatum, nowMs: number): bigint {
  const ada = datum.vesting.find((v) => v.policyId === "" && v.assetName === "");
  if (ada === undefined) return 0n;
  return vestedQuantity(ada.total, datum.startTime, datum.endTime, nowMs);
}

/**
 * Build (but do not sign or submit) a transaction locking a contributor
 * payout into the library vesting contract. Returns unsigned tx hex.
 */
export async function buildVestingLockTx(params: {
  txBuilder: MeshTxBuilder;
  datum: VestingDatum;
  utxos: UTxO[];
  changeAddress: string;
  networkId?: number;
}): Promise<string> {
  return buildLockTx({
    txBuilder: params.txBuilder,
    datum: params.datum,
    utxos: params.utxos,
    changeAddress: params.changeAddress,
    networkId: params.networkId,
  });
}
