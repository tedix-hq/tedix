---
"@tedix/cli": patch
---

When the multi-agent app is slow or down, its runner lane now logs one wait instead of a skipped task for every Work that was starting. The lane looks up the app's project for its repository once instead of on every start, tries a slow start-up call once more before giving up, and names the call and how long it waited when it still does not answer. Work that was starting during the outage retries when the lane's pause ends.
