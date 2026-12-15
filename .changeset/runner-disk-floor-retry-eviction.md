---
"@tedix/cli": patch
---

Runners now hold new Work only below 50 GB of free disk instead of 150 GB, matching what a new run actually uses (about 1.1 GB). When free disk drops under 100 GB, storage cleanup also removes checkouts kept for a retry, oldest first, after saving their commits and changes so the retry can restore them.
