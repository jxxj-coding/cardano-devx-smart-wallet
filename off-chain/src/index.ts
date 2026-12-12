// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { TreasuryContract } from "smart-wallet-off-chain";
//
// Node-only helpers (reading configuration from the environment, building a
// wallet from a mnemonic) live behind the "smart-wallet-off-chain/node"
// subpath so they never reach a browser bundle.
export * from "./contract.js";
export * from "./vesting.js";
