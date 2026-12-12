# Treasury — a multisig wallet with a per-period spend limit

**Team:** Muse · **Member:** Justin Harris (jjxx-muse@muse.ai)
**Built for:** Cardano DevX Hackathon (alwaystrue × IOG), December 2026
**Scaffolded with:** [cardano-init](https://github.com/aspect-build/cardano-init) (Aiken + MeshJS + Yaci DevKit)

## Why this exists

Small teams — DAOs, grant recipients, open-source collectives — hold shared
funds on Cardano today with either a single hot key (one compromise drains
everything) or a plain multisig (any threshold quorum can drain everything
in one transaction, and nothing slows a mistake or a rogue quorum down).

Treasury adds a guardrail that multisig alone lacks: **a hard, on-chain
spend limit per time window**. A 2-of-3 team treasury might allow at most
10,000 ADA out per 30 days. Day-to-day operations proceed with normal
multisig approval, but no single transaction — honest mistake or hostile
quorum — can move more than the window's remaining allowance. The only way
to move everything at once is an explicit, threshold-signed *close*, which
is a deliberate, visible act rather than a side effect of a routine spend.

Contributor payouts compose with the same idea: instead of handing a
contributor a lump sum, the team locks it into a linear vesting schedule
(see ContractsLibrary below), so funds unlock over time and unvested
remainders can be recovered.

## How it works

One Aiken spending validator (`on-chain/validators/treasury.ak`) holds the
funds in a single UTxO. The inline datum carries the whole policy:

| Field | Meaning |
|---|---|
| `signers` | Verification-key hashes allowed to approve |
| `threshold` | How many of them must sign (M-of-N) |
| `limit` | Max lovelace that may leave per window |
| `window_length` | Window duration in milliseconds |
| `window_start` | POSIX ms anchor of the current window |
| `spent` | Lovelace already spent in the current window |

Two redeemers:

- **`Spend { amount }`** — requires at least `threshold` listed signers in
  the transaction's extra signatories; `amount` must fit the current
  window's remaining limit (windows roll forward by whole multiples, so the
  allowance resets cleanly); exactly one treasury UTxO may be consumed; no
  minting; and exactly one continuing output returns the remainder to the
  script with an updated datum (`spent` increased, window rolled if needed,
  every other field byte-identical). Transaction validity must lie inside
  the accounting window, so a spend cannot be pre-signed in one window and
  executed in the next to double-dip the limit.
- **`Close`** — requires the same threshold, then drains the wallet to
  wherever the signers direct. This is the deliberate escape hatch:
  migrating signers, winding down, or moving to a new policy.

The full specification — actors, rules, invariants, limitations — is in
[`spec/treasury.md`](spec/treasury.md).

## ContractsLibrary

This project uses [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
where the library is the right tool, and says plainly where it is not:

- **Contributor vesting is the library's linear vesting contract, used
  as-is** via `@contracts-library/meshjs` (`off-chain/src/vesting.ts` is a
  thin wrapper that shapes an ada-only payout datum and calls the library's
  `buildLockTx` / `vestedQuantity` / `vestingScriptAddress`). The validator,
  datum format, and transaction construction are the library's, not ours.
- **The treasury validator is hand-written in Aiken**, following the pattern
  of the library's smart-wallet design (a signer set + threshold guarding a
  delegated spending policy), with the spend-limit policy inlined in the
  datum instead of delegated to a separate script. The library's full
  smart-wallet stack (settings UTxO, account NFT, withdraw-zero delegation)
  is considerably more machinery than this use case needs, and composing it
  correctly was not feasible to verify within the hackathon window; a small
  validator we could test exhaustively was the safer engineering choice.
- **Version pin:** `@contracts-library/meshjs@0.1.0`. The current 0.2.0
  release requires `@meshsdk/core ^2.0.0`, while cardano-init scaffolds
  MeshJS 1.9 — 0.1.0 is the release whose peer range matches the scaffolded
  stack. (Feedback for the DevX team: this version skew between cardano-init
  and ContractsLibrary is exactly the kind of friction new builders hit
  first; aligning them would help.)

## Preprod deployment status

Honest status as of submission: **the validator is not yet deployed to
preprod, because we could not obtain preprod test ADA from our build
environment** — the official faucet is captcha-gated and its API endpoint
was unreachable from our network, and we do not bypass captchas. Everything
needed to deploy is ready and verified locally:

| Item | Value |
|---|---|
| Script hash | `5bdabf69b07dc3a57c991af34da0fde94161ba496523d44189b56b12` |
| Treasury script address (preprod) | `addr_test1wpda40mfkp7u8ftunyd0xndqlh55zcd6f9jj84zp3x6kkysfekskk` |
| ContractsLibrary vesting address (preprod) | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| Minting policy ID | None — the design mints nothing |
| Demo wallet awaiting test ADA | `addr_test1qq0rkkdxck0vj3g3d57tqtz2zmtk3sssx27tt9hmdpx0cjkgytgkr9ws5gjjk7fe2ruahanmzj7xnuazfyz6rmzqmkdsz8uphw` |

The script address is derived from the committed blueprint
(`blueprint/plutus.json`) and is what `just frontend` prints. Once the demo
wallet (or any wallet you configure) holds preprod test ADA, one script
creates a live treasury and prints the follow-up commands:

```bash
SIGNER_VKH=<payment key hash from step 1> ./scripts/preprod-demo.sh
```

## Quick start

Prerequisites: [just](https://github.com/casey/just),
[Aiken](https://aiken-lang.org), Node.js 24.

```bash
just build      # build on-chain (regenerates blueprint/plutus.json), then off-chain
just test       # on-chain tests + off-chain unit tests
just frontend   # read-only status against preprod — no keys needed
```

`just frontend` talks to preprod through the keyless Koios public API by
default and prints the validator, script hash, treasury address, and
vesting address. Pass a treasury UTxO reference to see live wallet state —
balance, signers, threshold, window end, and remaining limit:

```bash
just frontend <txHash>#<index>
```

### Signing commands

Copy `.env.example` values as needed; put a wallet mnemonic in
`off-chain/.env.local` (gitignored) to sign. Provider selection is driven by
`.env`: a local Yaci devnet (`INDEXER_URL`) wins, then Blockfrost
(`BLOCKFROST_PROJECT_ID`), then keyless Koios.

```bash
just -f off-chain/Justfile wallet     # your address + payment key hash (signer id)
just -f off-chain/Justfile create 100000000 2 10000000 30 <vkh1>,<vkh2>,<vkh3>
just -f off-chain/Justfile spend  <txHash>#<index> 5000000 <recipient> <vkh1>,<vkh2>
just -f off-chain/Justfile close  <txHash>#<index> <destination> <vkh1>,<vkh2>
just -f off-chain/Justfile vest   <beneficiaryVkh> 50000000 0 90
```

Amounts are lovelace. `create` locks funds under a threshold-of-signers
policy with a per-window limit; `spend` moves funds within the limit and
returns the continuing UTxO; `close` drains; `vest` locks a contributor
payout into ContractsLibrary linear vesting (start delay and duration in
days). For thresholds above 1, each approving signer adds their signature
to the same transaction before submission.

## Tests

- **On-chain** (`just test-on-chain`): 13 Aiken tests — spend within limit,
  spend exactly at limit, spend after window reset, close; and rejections
  for below-threshold, stranger signer, over-limit, validity escaping the
  window, datum tampering (lowered threshold), amount tampering, double
  treasury input, zero amount, and below-threshold close.
- **Off-chain** (`just test-off-chain`): 34 unit tests — datum codec against
  both Mesh data forms, window accounting mirrors, config validation,
  script address derivation, and the ContractsLibrary vesting schedule math.
- **Devnet end-to-end** (`just test-integration`): a create → spend → close
  round-trip against a Yaci DevKit devnet, gated on a running devnet. On
  our build machine this could not run: the box is heavily CPU-throttled
  and Yaci Store's cold start exceeds its fixed 40-second watchdog, so the
  indexer never comes up. The test itself is the standard cardano-init
  pattern and should pass on a normal machine; we did not want to claim a
  green run we never saw.

## Architecture

```
smart-wallet/
├── Justfile              # build / test / frontend orchestration
├── on-chain/             # Aiken validator + tests (validators/treasury.ak)
├── off-chain/            # MeshJS bindings, CLI, ContractsLibrary vesting
├── devnet/               # Yaci DevKit local chain
├── blueprint/            # CIP-57 blueprint (plutus.json) — chain↔off-chain contract
├── spec/                 # Protocol specification (treasury.md)
├── scripts/              # preprod-demo.sh deployment walkthrough
└── pitch.pdf             # Business-phase pitch
```

The blueprint is the contract between the halves: the off-chain library
bundles `blueprint/plutus.json` at build time, so the TypeScript always
knows the exact validator it is talking to. `.env` is the connection seam —
components read `CARDANO_NETWORK` and provider settings from it and never
hard-code endpoints.

## Security notes and limitations

- The validator counts **distinct listed signers** present in
  `extra_signatories`; listing a signer twice in the datum does not double
  their vote, and unlisted signers count for nothing.
- Exactly one treasury input per spend prevents double-satisfaction across
  two treasury UTxOs; the continuing output must return to the same script
  address with the exact remaining lovelace and a datum identical except
  for window accounting.
- Validity-range pinning prevents executing a spend outside the window it
  was accounted in.
- **Limitations (v1):** lovelace only (native tokens in the UTxO are not
  part of the wallet and would block spends); one UTxO per treasury, so
  spends are serialized; the limit is per wallet, not per signer; signer
  set, threshold, limit, and window length are immutable — changing policy
  means closing and recreating. Creation does not validate the datum
  on-chain, so the off-chain builder validates configs before locking, and
  funders should verify a treasury's datum (e.g. via `just frontend`)
  before sending it money.
- This code has not been audited. It is a hackathon submission; do not hold
  mainnet funds with it without independent review.

## Roadmap

Reference-script publication to cut spend fees; native-token support;
per-signer sub-limits; signer rotation via a threshold-signed update
redeemer; a browser frontend with CIP-30 wallet signing for co-signers;
mainnet deployment with the Cardano Foundation bounty path.
