---
"@tedix/cli": patch
---

Preserve landed commit evidence when an independent verifier returns malformed output. Record verifier protocol faults separately from failed acceptance checks, retry verification at most three rounds, and request implementation repair only after a valid report refutes the accepted outcome.
