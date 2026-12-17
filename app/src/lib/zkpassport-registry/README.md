# ZKPassportRegistry artifact

`ZKPassportRegistry.json` is the compiled ZKPassport registry the Aztec testnet instance runs since its 2 Dec 2025 upgrade
(class `0x12484de614598379501c857f038824ff9b6c41365f60b7e2bff84ce6f81339a7`, compiled with Aztec 6.1).

Source: `packages/aztec/ts/registry/ZKPassportRegistry.json` of <https://github.com/zkpassport/zkpassport-packages> at commit
`1aa9d007601433e1c0c63d1bde4f260cbae6bd39` (main, 3 Dec 2025), copied unchanged. `@zkpassport/aztec` 0.1.0-beta.x still bundles the previous
artifact (class `0x2980…bb55`) and no release carries this one yet.

`../register.ts` registers this artifact in the PXE only if its class is the registry's current class on the node; after a further
upgrade registration stops with a message naming both classes. Replace the file (and this commit pin) with the artifact of the new
build, or drop it once `@zkpassport/aztec` ships it.

## Swapping CrispAztec.json after a deploy

The app refuses any contract class but this artifact's, so every new `CrispAztec` deploy needs this file replaced in the same
rollout: copy the build's `target/crisp_aztec-CrispAztec.json` re-serialised without whitespace (`jq -c .`), update the class and
commit below, and check `getContractClassFromArtifact(artifact)` equals the instance's `currentContractClassId`. The build embeds the
paths of the machine it was compiled on in `file_map[*].path`; replace them before committing (they are not part of the class):
`perl -pi -e 's#"path":"/[^"]*?/(nargo/)#"path":"$1#g; s#"path":"/[^"]*?/(contracts/)#"path":"$1#g' CrispAztec.json` (portable: no `sed -i`
flavour), then `grep -cE '"path":"(/|[A-Za-z]:)' CrispAztec.json` must print 0 (no absolute path of any user or OS is left; extend the
substitution if it does not) and the class id must not change. Then register and
vote once through the site before announcing.

## CrispAztec.json

The compiled `CrispAztec` of theinterfold/CRISP `main` at the 0.31.0 release (`e010d34`, with the audit fix H-1 of PR #68: `cast` takes the
explicit parent and the slot's last-seen guard, and refuses a leaf a second time), `extensions/aztec/contracts/target/crisp_aztec-CrispAztec.json`
built from a neutral path, JSON re-serialised without whitespace and with the build directory's prefix stripped from `file_map`. Class
`0x18936246e58e0ac4a650fe817eb35f3e481deed84782697bf29ebffe397385fc` (recomputed with `getContractClassFromArtifact`; it is also the class
`@crisp-e3/aztec` 0.31.0 inlines). It has never been deployed: the testnet `CrispAztec` `0x2ce63b84…ba05b` behind the Sepolia board
`0x1564dA6aF49A18F0a8E394150d3f4f370F82b084` is the earlier class `0x167b5397…7d3d` (whose `cast` has no guard), so the **testnet site
needs a redeploy of `CrispAztec` and a new board before it works with this build**; a contract of another class is refused with a message
naming both. The first mainnet deploy is of this class.
