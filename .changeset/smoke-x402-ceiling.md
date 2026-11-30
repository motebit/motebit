---
"motebit": patch
---

`motebit smoke x402` signs only the payment the smoke itself computed. The buyer signed whatever the relay's 402 asked for: any amount, `payTo`, asset, network, transfer method (including an unlimited permit2 `approve`), extensions and validity window. With `--mainnet` the buyer EOA holds real USDC, so a buggy or compromised relay, or anyone in the middle of a non-TLS relay URL, could take the whole balance.

Now a policy registered on the x402 client keeps a requirement only when it is x402 v2, scheme `exact`, on the smoke's own network and USDC contract, EIP-3009 (no permit2 or EIP-2612), with an `amount` of decimal digits at most 10526 atomic USDC ($0.010526: the relay's gross-up of the $0.01 listing at the default 5% fee, computed in integers), and an integer `maxTimeoutSeconds` in (0, 600]. A 402 that declares any extensions is refused. A relay charging more than the default fee is refused too; that is intended.

The ceiling is per run, not a wallet limit. Nothing aggregates across runs, so N runs can pay N times. The 402's `payTo` is still the relay's word; the ceiling bounds that loss to $0.010526 per run.

Failures now say which of three things happened: the smoke refused the 402 ("Nothing was signed"), the request failed before any payment was created ("Nothing was signed"), or an authorization WAS signed. The last report names the payer, nonce and expiry, says not to rerun before it expires, and points to the onchain `authorizationState` as the truth. A failure inside payment creation that comes after the signature is reported as signed too. Before this change, a failure after signing did not say that money might have moved, which invited a rerun that paid twice.
