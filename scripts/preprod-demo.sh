#!/usr/bin/env bash
# Preprod deployment demo for the Treasury wallet.
#
# Prerequisites:
#   1. A preprod wallet mnemonic in off-chain/.env.local (see .env.example):
#        MNEMONIC=word1 word2 ... word24
#   2. That wallet funded with preprod test ADA from the Cardano faucet:
#        https://docs.cardano.org/cardano-testnets/tools/faucet
#      (select Preprod, paste the address printed by step 1 below)
#   3. Tools on PATH: just, node, npm.
#
# The script is idempotent in intent but not in effect: every run creates a
# NEW treasury UTxO. Read the output before re-running.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== 1. Wallet (fund this address with preprod test ADA) =="
just -f off-chain/Justfile wallet

echo
echo "== 2. Validator status on preprod (read-only) =="
just frontend

# Treasury parameters for the demo: lock 100 ADA, 1-of-1 signer (the wallet
# above), at most 10 ADA spendable per 1-day window. For a real team
# treasury pass every signer's payment key hash and a threshold above 1.
SIGNER_VKH="${SIGNER_VKH:?Set SIGNER_VKH to the payment key hash printed in step 1}"
echo
echo "== 3. Create the treasury (100 ADA, limit 10 ADA/day) =="
just -f off-chain/Justfile create 100000000 1 10000000 1 "$SIGNER_VKH"

echo
echo "Next: note the treasury UTxO reference from the create transaction,"
echo "then inspect and spend within the limit:"
echo "  just frontend <txHash>#<index>"
echo "  just -f off-chain/Justfile spend <txHash>#<index> 5000000 <recipientAddress> $SIGNER_VKH"
