# Treasury — multisig wallet with a per-period spend limit

## What it is

A team treasury for Cardano: funds are locked at a script address and can
only move when **both** of these hold:

1. at least `threshold` of the named signers sign the transaction, and
2. the amount fits inside a rolling spend limit — at most `limit` lovelace
   per `window_length` milliseconds.

The point is blast-radius control. A single compromised or careless key
cannot drain the treasury: it cannot reach the threshold alone, and even a
full threshold quorum cannot move more than the window budget before the
next window starts, which gives the rest of the team time to react.

## Actors

- **Signers** — the verification keys named in the datum. Any `threshold` of
  them together can spend (within the limit) or close the wallet.
- **Anyone** — may pay lovelace *into* the script address. Note the wallet
  is a single UTxO with a datum; extra UTxOs sent to the address without the
  datum are not part of the wallet (see Limitations).

## Validator

One spending validator, `treasury` (`on-chain/validators/treasury.ak`), no
parameters. The script address is therefore the same for every wallet; the
datum distinguishes them.

### Datum (`TreasuryDatum`)

| Field | Meaning |
|---|---|
| `signers` | List of verification-key hashes allowed to approve. |
| `threshold` | Signatures required (>= 1, <= number of signers). |
| `limit` | Max lovelace that may leave per window. |
| `window_length` | Window length in milliseconds (> 0). |
| `window_start` | POSIX ms anchor of the current window. Windows are `[window_start + k*window_length, ...)` for integer k >= 0. |
| `spent` | Lovelace already spent inside the current window. |

### Redeemers (`TreasuryAction`)

- `Spend { amount }` — pay `amount` lovelace out, keep the rest locked.
- `Close` — drain the wallet entirely.

### Rules enforced on `Spend`

- At least `threshold` distinct datum signers appear in
  `tx.extra_signatories`. (Counting is over the signatory set, so a signer
  listed twice in the datum still counts once.)
- Exactly one input comes from the script address. Spending two wallet
  UTxOs in one transaction is rejected: one continuing output cannot
  account for two budgets.
- No minting or burning in the transaction.
- The wallet UTxO holds lovelace only.
- `0 < amount < balance` and `spent_before + amount <= limit`, where
  `spent_before` is `spent` if the transaction's validity start falls in
  the current window, or 0 if whole windows have elapsed (the anchor then
  rolls forward by whole windows).
- The validity range must be bounded, start at or after `window_start`,
  and end no later than the end of the accounting window — otherwise the
  transaction could execute in a later window than the one it charges.
- Exactly one continuing output returns to the script address, holding
  `balance - amount` lovelace (and nothing else) under a datum identical
  to the input datum except for the rolled `window_start` and increased
  `spent`. This is what makes the limit cumulative across transactions.

### Rules enforced on `Close`

- Threshold signatures, exactly one script input, no minting. Where the
  funds go is the signers' choice.

## Transactions

- **Create** — pay lovelace to the script address with an inline
  `TreasuryDatum` (`spent = 0`, `window_start = now`). Off-chain builder
  validates the datum (threshold in range, positive limit/window).
- **Spend** — consume the wallet UTxO with `Spend { amount }`, pay the
  recipient, return the continuing output, set a bounded validity range
  inside the current window, collect threshold signatures.
- **Close** — consume the wallet UTxO with `Close`, send the balance
  anywhere, collect threshold signatures.

## Invariants

- The wallet balance only decreases through threshold-signed spends bounded
  by the window limit, or a threshold-signed close.
- `spent` in the datum always equals the total that left the wallet inside
  the window anchored at `window_start`.
- Signer set, threshold, limit, and window length never change after
  creation (the continuing datum must match). Changing them means closing
  and recreating the wallet — deliberately, so configuration changes are
  visible on chain as a new wallet.

## Limitations (v1)

- Lovelace only. Native tokens sent to the script address cannot be spent
  through `Spend`; `Close` can recover a UTxO that carries them only if it
  is the wallet UTxO itself, and `Spend` rejects a wallet UTxO holding
  tokens. Do not send tokens to the treasury address.
- One wallet UTxO. Top-ups must go through a spend-shaped transaction that
  merges funds, or simply create a second wallet; a plain payment to the
  address creates a separate UTxO the validator does not manage.
- The limit is per wallet, not per signer, and windows are anchored at
  creation time rather than aligned to wall-clock periods.
- No signer rotation. See Invariants.
