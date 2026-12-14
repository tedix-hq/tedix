---
"@tedix/cli": patch
---

Runners prepare many checkouts at once without queuing behind each other. Preparations within 45 seconds of a fetch of origin/main reuse it. Files are checked out and old run folders are deleted without holding the shared Git locks. Each preparation logs how long it waited for those locks as `checkout-prepared`.
