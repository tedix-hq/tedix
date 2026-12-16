---
"@tedix/cli": patch
---

Storage cleanup can reclaim old run folders after Tedix confirms their Attempt ended or the local T3 host confirms the thread is gone, even when a receipt still says the run is live. Under disk pressure, failed or cancelled runs left waiting for a retry can be reclaimed after their work is saved.
