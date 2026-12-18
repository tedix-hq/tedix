---
"@tedix/cli": patch
---

Keep Azure and Bedrock startup credits separate for hosted OpenCode routes. Replace a shared `t3/opencode` entry with the relevant provider keys, `t3/opencode/azure` or `t3/opencode/amazon-bedrock`. A weekly reserve you set is now a minimum, even near reset or after a quiet week.

Use `paceReservePercentByOwner` to increase a reserve for someone's Work, or `sharedAccountSlots` to give routes on the same machine a common run limit.
