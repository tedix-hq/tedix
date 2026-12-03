---
"@tedix/cli": patch
---

`lane serve` no longer relaunches a run whose result Tedix refuses. Before, when the server refused a declared result (`NOT_READY`), or the live Work contract differed from the result at the same Work version, the runner kept the result until the Attempt's lease ran out. The expired Attempt then relaunched the same session, which returned the same result again. Now the Attempt settles failed with the refusal in its note and the `settlement-refused` log event, and a contract mismatch names each differing field.
