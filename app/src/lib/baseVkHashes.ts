/**
 * The Poseidon2 hashes of the verification keys of the two base circuits (`user_data_encryption`, `crisp`, `noir-recursive-no-zk`) of each
 * BFV preset in `@crisp-e3/sdk` 0.30.0: what a `CrispAztec` deployment is constructed with (`encryptionVkHash`, `crispVkHash`) and what `cast`
 * compares every ballot's proofs with. Measured with bb.js (Chrome, WebKit, Node) and the mobile app's native Barretenberg, which agree.
 * Kept here for the tests and the deployment checklist; a new SDK release that changes the circuits changes them.
 */
export const BASE_VK_HASHES = {
  'insecure-64': {
    encryption: '0x0e3125146d5c11b54cd466942d48661d73cf3e4b987ab5c5c6cd8d736747805b',
    crisp: '0x1bfc0bf296db462aa99f853566cadea70e63856f800d156616d1c52539a92a51',
  },
  'secure-8192': {
    encryption: '0x2d3310e93b6dbb75dce12dea382f47cac8b552cd26fe060390495c173bfeb28a',
    crisp: '0x057ee1af2d57713a105f42ae78b645861ee996ff505fbfea8671407b4dce11d7',
  },
} as const
