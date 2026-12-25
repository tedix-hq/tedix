---
"@tedix/cli": patch
---

Claude and ChatGPT plans now stay open for Work while their use is under the weekly pace line. A short burst no longer pauses them. When both are open, Work goes to the plan with the most allowance to lose for the hours left before its reset.

The weekly reserve now shrinks to the near-limit floor in the last 30 hours, also when you set `paceReservePercent`. Set `paceTaperHours` to 0 to keep the full reserve until the reset. A plan over its line takes no new Work, and the note on waiting Work says which plan it waits for and about when it opens. Work no longer steps down to a smaller model or lower effort to keep using a plan over its line.
