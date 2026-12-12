use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use aiken/interval.{Finite}
use cardano/address
use cardano/assets
use cardano/transaction
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}

// Multisig treasury wallet with a per-period spend limit.
//
// A team treasury on Cardano usually means one hot wallet that any single
// key holder can drain. This validator is the guardrail version: funds sit
// at the script address under a datum naming the signer set, and moving
// money out takes two independent approvals at once —
//
//   1. at least `threshold` of the named signers must sign, and
//   2. the amount must fit inside a rolling spend limit: at most `limit`
//      lovelace per `window_length` milliseconds.
//
// The limit is enforced by accounting in the datum itself. Every `Spend`
// transaction must return a single continuing output to the script address
// whose datum records how much of the current window's budget is used, so
// the budget cannot be reset by splitting spends across transactions.
// `Close` (also threshold-signed) drains the wallet and ends it.
//
// The treasury holds lovelace only in this version; native tokens sent to
// the script address are not spendable through `Spend` (see spec/treasury.md).

/// State of one treasury wallet, carried as the inline datum of its UTxO.
/// Times are POSIX milliseconds, matching the ledger's validity range.
pub type TreasuryDatum {
  /// Verification-key hashes allowed to approve spends.
  signers: List<VerificationKeyHash>,
  /// How many of `signers` must sign any spend or close (>= 1).
  threshold: Int,
  /// Maximum lovelace that may leave the wallet per window.
  limit: Int,
  /// Window length in milliseconds (> 0).
  window_length: Int,
  /// Start of the current window (POSIX ms). Windows are anchored here:
  /// window k covers [window_start + k*window_length, +window_length).
  window_start: Int,
  /// Lovelace already spent inside the current window.
  spent: Int,
}

/// What a transaction wants to do with the treasury UTxO.
pub type TreasuryAction {
  /// Pay `amount` lovelace out of the wallet (to wherever the transaction
  /// sends it), keeping the rest locked under an updated datum.
  Spend { amount: Int }
  /// Drain the wallet entirely. Still needs threshold signatures.
  Close
}

validator treasury {
  spend(
    datum: Option<TreasuryDatum>,
    redeemer: TreasuryAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum

    // The UTxO being spent, and the credential that identifies this script.
    expect Some(own_input) =
      list.find(tx.inputs, fn(input) { input.output_reference == own_ref })
    let own_credential = own_input.output.address.payment_credential

    // One wallet UTxO per transaction. Spending two treasury UTxOs at once
    // would let a single continuing output satisfy both validators while
    // the second wallet's budget accounting is skipped.
    let script_inputs =
      list.count(
        tx.inputs,
        fn(input) {
          input.output.address.payment_credential == own_credential
        },
      )

    // Count distinct required signers. `extra_signatories` is a set, so
    // counting signatories that appear in the datum is safe even if the
    // datum accidentally lists a signer twice.
    let signed =
      list.count(
        tx.extra_signatories,
        fn(signatory) { list.has(datum.signers, signatory) },
      )
    let threshold_met =
      datum.threshold >= 1 &&
      datum.threshold <= list.length(datum.signers) &&
      signed >= datum.threshold

    // No minting or burning alongside a treasury spend: token movements
    // would complicate the value accounting below for no benefit.
    let no_mint = assets.is_zero(tx.mint)

    when redeemer is {
      Close -> threshold_met && script_inputs == 1 && no_mint

      Spend { amount } -> {
        // Datum sanity. A malformed datum locks the wallet until `Close`;
        // the off-chain builder refuses to create one.
        expect datum.window_length > 0
        expect datum.limit >= 0
        expect datum.spent >= 0

        // The wallet holds lovelace only.
        let balance = assets.lovelace_of(own_input.output.value)
        let lovelace_only =
          assets.is_zero(assets.without_lovelace(own_input.output.value))

        // The transaction must declare a bounded validity range. `now` is
        // its start; the end must fall inside the same accounting window,
        // otherwise the transaction could execute in a later window than
        // the one its datum update charges.
        expect Finite(now) = tx.validity_range.lower_bound.bound_type
        expect Finite(valid_until) = tx.validity_range.upper_bound.bound_type
        expect now >= datum.window_start

        // Roll the window forward if whole windows have elapsed.
        let elapsed_windows = (now - datum.window_start) / datum.window_length
        let window_start =
          datum.window_start + elapsed_windows * datum.window_length
        let spent_before = if elapsed_windows > 0 {
          0
        } else {
          datum.spent
        }

        // Exactly one continuing output back to the script address, holding
        // the remaining balance under the updated datum. This is what makes
        // the spend limit cumulative rather than per-transaction.
        let script_outputs =
          list.filter(
            tx.outputs,
            fn(output) {
              output.address.payment_credential == own_credential
            },
          )
        expect [next_output] = script_outputs
        expect InlineDatum(raw_next_datum) = next_output.datum
        expect next_datum: TreasuryDatum = raw_next_datum

        threshold_met && script_inputs == 1 && no_mint && lovelace_only && amount > 0 && amount < balance && valid_until <= window_start + datum.window_length && spent_before + amount <= datum.limit && assets.lovelace_of(next_output.value) == balance - amount && assets.is_zero(assets.without_lovelace(next_output.value)) && next_datum == TreasuryDatum {
          ..datum,
          window_start,
          spent: spent_before + amount,
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const signer_a: VerificationKeyHash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const signer_b: VerificationKeyHash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const signer_c: VerificationKeyHash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const stranger: VerificationKeyHash = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const script_hash: ScriptHash = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const day_ms = 86_400_000

const t0 = 1_000_000_000_000

fn test_datum() -> TreasuryDatum {
  TreasuryDatum {
    signers: [signer_a, signer_b, signer_c],
    threshold: 2,
    limit: 10_000_000,
    window_length: day_ms,
    window_start: t0,
    spent: 0,
  }
}

fn treasury_address() -> address.Address {
  address.from_script(script_hash)
}

fn mock_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

fn treasury_input(index: Int, balance: Int, datum: TreasuryDatum) -> Input {
  Input {
    output_reference: mock_ref(index),
    output: Output {
      address: treasury_address(),
      value: assets.from_lovelace(balance),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn wallet_output(balance: Int, datum: TreasuryDatum) -> Output {
  Output {
    address: treasury_address(),
    value: assets.from_lovelace(balance),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn payout_output(lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(stranger),
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn spend_tx(
  datum: TreasuryDatum,
  balance: Int,
  amount: Int,
  signatories: List<VerificationKeyHash>,
  now: Int,
  valid_until: Int,
  next_datum: TreasuryDatum,
  continuing_balance: Int,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [treasury_input(0, balance, datum)],
    outputs: [
      payout_output(amount),
      wallet_output(continuing_balance, next_datum),
    ],
    extra_signatories: signatories,
    validity_range: interval.between(now, valid_until),
  }
}

test spend_within_limit() {
  let datum = test_datum()
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [signer_a, signer_b],
      t0 + 1000,
      t0 + 2000,
      TreasuryDatum { ..datum, spent: 5_000_000 },
      95_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_at_limit() {
  let datum = TreasuryDatum { ..test_datum(), spent: 5_000_000 }
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [signer_a, signer_c],
      t0 + 1000,
      t0 + 2000,
      TreasuryDatum { ..datum, spent: 10_000_000 },
      95_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_below_threshold() fail {
  let datum = test_datum()
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [signer_a],
      t0 + 1000,
      t0 + 2000,
      TreasuryDatum { ..datum, spent: 5_000_000 },
      95_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_by_strangers() fail {
  let datum = test_datum()
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [stranger, signer_a],
      t0 + 1000,
      t0 + 2000,
      TreasuryDatum { ..datum, spent: 5_000_000 },
      95_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_over_limit() fail {
  let datum = TreasuryDatum { ..test_datum(), spent: 8_000_000 }
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [signer_a, signer_b],
      t0 + 1000,
      t0 + 2000,
      TreasuryDatum { ..datum, spent: 13_000_000 },
      95_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_after_window_reset() {
  // Previous window fully spent; two windows later the budget is fresh and
  // the anchor rolls forward by whole windows.
  let datum = TreasuryDatum { ..test_datum(), spent: 10_000_000 }
  let now = t0 + 2 * day_ms + 5000
  let tx =
    spend_tx(
      datum,
      100_000_000,
      10_000_000,
      [signer_b, signer_c],
      now,
      now + 1000,
      TreasuryDatum {
        ..datum,
        window_start: t0 + 2 * day_ms,
        spent: 10_000_000,
      },
      90_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 10_000_000 }, mock_ref(0), tx)
}

test spend_validity_beyond_window() fail {
  // A transaction valid past the window end could execute next window while
  // charging this window's budget.
  let datum = test_datum()
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [signer_a, signer_b],
      t0 + day_ms - 1000,
      t0 + day_ms + 1000,
      TreasuryDatum { ..datum, spent: 5_000_000 },
      95_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_datum_tampering() fail {
  // Continuing datum quietly lowers the threshold to 1.
  let datum = test_datum()
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [signer_a, signer_b],
      t0 + 1000,
      t0 + 2000,
      TreasuryDatum { ..datum, threshold: 1, spent: 5_000_000 },
      95_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_value_tampering() fail {
  // Claims to spend 5 ADA but the continuing output only drops by 4.
  let datum = test_datum()
  let tx =
    spend_tx(
      datum,
      100_000_000,
      5_000_000,
      [signer_a, signer_b],
      t0 + 1000,
      t0 + 2000,
      TreasuryDatum { ..datum, spent: 5_000_000 },
      96_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_two_treasury_inputs() fail {
  // Two wallet UTxOs in one transaction: one continuing output cannot
  // account for both budgets.
  let datum = test_datum()
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        treasury_input(0, 100_000_000, datum),
        treasury_input(1, 100_000_000, datum),
      ],
      outputs: [
        payout_output(5_000_000),
        wallet_output(
          195_000_000,
          TreasuryDatum { ..datum, spent: 5_000_000 },
        ),
      ],
      extra_signatories: [signer_a, signer_b],
      validity_range: interval.between(t0 + 1000, t0 + 2000),
    }
  treasury.spend(Some(datum), Spend { amount: 5_000_000 }, mock_ref(0), tx)
}

test spend_zero_amount() fail {
  let datum = test_datum()
  let tx =
    spend_tx(
      datum,
      100_000_000,
      0,
      [signer_a, signer_b],
      t0 + 1000,
      t0 + 2000,
      datum,
      100_000_000,
    )
  treasury.spend(Some(datum), Spend { amount: 0 }, mock_ref(0), tx)
}

test close_with_threshold() {
  let datum = test_datum()
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [treasury_input(0, 100_000_000, datum)],
      outputs: [payout_output(99_000_000)],
      extra_signatories: [signer_a, signer_b],
    }
  treasury.spend(Some(datum), Close, mock_ref(0), tx)
}

test close_below_threshold() fail {
  let datum = test_datum()
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [treasury_input(0, 100_000_000, datum)],
      outputs: [payout_output(99_000_000)],
      extra_signatories: [signer_a],
    }
  treasury.spend(Some(datum), Close, mock_ref(0), tx)
}
