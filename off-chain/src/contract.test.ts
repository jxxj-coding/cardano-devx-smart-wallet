import { describe, expect, it } from "vitest";

import {
  dataToDatum,
  datumToData,
  getBundledTreasuryScript,
  hasBundledBlueprint,
  remainingLimit,
  rollWindow,
  TreasuryContract,
  TreasuryDatum,
  validateConfig,
} from "./contract.js";
import {
  contributorVestingDatum,
  vestedLovelace,
  vestingAddress,
} from "./vesting.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so blueprint-dependent tests run only once
// the on-chain component has been built. Everything here is offline: datum
// codecs, window math, and address derivation are pure.
const bundled = hasBundledBlueprint();

const SIGNER_A = "aa".repeat(28);
const SIGNER_B = "bb".repeat(28);
const SIGNER_C = "cc".repeat(28);
const DAY = 86_400_000n;
const T0 = 1_000_000_000_000n;

const datum: TreasuryDatum = {
  signers: [SIGNER_A, SIGNER_B, SIGNER_C],
  threshold: 2,
  limit: 10_000_000n,
  windowLength: DAY,
  windowStart: T0,
  spent: 4_000_000n,
};

describe("Treasury datum codec", () => {
  it("encodes as constructor-0 Mesh Data", () => {
    expect(datumToData(datum)).toEqual({
      alternative: 0,
      fields: [
        datum.signers,
        2n,
        datum.limit,
        datum.windowLength,
        datum.windowStart,
        datum.spent,
      ],
    });
  });

  it("decodes the PlutusData form deserializeDatum returns", () => {
    // The exact shape deserializeDatum produces for this datum.
    const plutusData = {
      constructor: 0n,
      fields: [
        { list: datum.signers.map((bytes) => ({ bytes })) },
        { int: BigInt(datum.threshold) },
        { int: datum.limit },
        { int: datum.windowLength },
        { int: datum.windowStart },
        { int: datum.spent },
      ],
    };
    expect(dataToDatum(plutusData)).toEqual(datum);
  });

  it("rejects data that is not a treasury datum", () => {
    expect(() => dataToDatum({ constructor: 1n, fields: [] })).toThrow();
  });
});

describe("Treasury window accounting", () => {
  it("keeps spent inside the current window", () => {
    const rolled = rollWindow(datum, T0 + 1000n);
    expect(rolled.windowStart).toBe(T0);
    expect(rolled.spentBefore).toBe(4_000_000n);
    expect(rolled.windowEnd).toBe(T0 + DAY);
    expect(remainingLimit(datum, T0 + 1000n)).toBe(6_000_000n);
  });

  it("resets after whole windows elapse and rolls the anchor", () => {
    const rolled = rollWindow(datum, T0 + 2n * DAY + 5000n);
    expect(rolled.windowStart).toBe(T0 + 2n * DAY);
    expect(rolled.spentBefore).toBe(0n);
    expect(remainingLimit(datum, T0 + 2n * DAY + 5000n)).toBe(10_000_000n);
  });

  it("never reports a negative remaining limit", () => {
    const over = { ...datum, spent: 12_000_000n };
    expect(remainingLimit(over, T0 + 1000n)).toBe(0n);
  });
});

describe("Treasury config validation", () => {
  const config = {
    signers: [SIGNER_A, SIGNER_B],
    threshold: 2,
    limit: 10_000_000n,
    windowLength: DAY,
  };

  it("accepts a sane config", () => {
    expect(validateConfig(config)).toEqual([]);
  });

  it("rejects unreachable thresholds and duplicates", () => {
    expect(validateConfig({ ...config, threshold: 3 })).not.toEqual([]);
    expect(validateConfig({ ...config, threshold: 0 })).not.toEqual([]);
    expect(
      validateConfig({ ...config, signers: [SIGNER_A, SIGNER_A] }),
    ).not.toEqual([]);
    expect(validateConfig({ ...config, limit: 0n })).not.toEqual([]);
    expect(validateConfig({ ...config, signers: ["xyz"] })).not.toEqual([]);
  });
});

describe("Treasury script derivation", () => {
  it.runIf(bundled)("bundles the treasury validator from the blueprint", () => {
    expect(getBundledTreasuryScript().length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("derives a testnet script address and hash", () => {
    const contract = new TreasuryContract({
      fetcher: undefined as never,
      submitter: undefined as never,
      wallet: undefined as never,
      networkId: 0,
      network: "preprod",
    });
    expect(contract.scriptHash()).toMatch(/^[0-9a-f]{56}$/);
    expect(contract.scriptAddress().startsWith("addr_test")).toBe(true);
  });
});

describe("Contributor vesting (ContractsLibrary)", () => {
  const vesting = contributorVestingDatum({
    beneficiaryKeyHash: SIGNER_A,
    lockerKeyHash: SIGNER_B,
    lovelace: 100_000_000n,
    startMs: Number(T0),
    endMs: Number(T0 + 10n * DAY),
    recoveryMs: Number(T0 + 40n * DAY),
  });

  it("derives the library vesting script address", () => {
    expect(vestingAddress(0).startsWith("addr_test")).toBe(true);
  });

  it("vests linearly between start and end", () => {
    expect(vestedLovelace(vesting, Number(T0))).toBe(0n);
    expect(vestedLovelace(vesting, Number(T0 + 5n * DAY))).toBe(50_000_000n);
    expect(vestedLovelace(vesting, Number(T0 + 10n * DAY))).toBe(100_000_000n);
    expect(vestedLovelace(vesting, Number(T0 + 20n * DAY))).toBe(100_000_000n);
  });

  it("rejects inverted schedules", () => {
    expect(() =>
      contributorVestingDatum({
        beneficiaryKeyHash: SIGNER_A,
        lockerKeyHash: SIGNER_B,
        lovelace: 1_000_000n,
        startMs: 2000,
        endMs: 1000,
        recoveryMs: 3000,
      }),
    ).toThrow();
  });
});
