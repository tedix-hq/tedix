---
"@tedix/cli": patch
---

A run whose Attempt the server refused no longer keeps sending repository inspection reports and getting another 409. The runner now fails those reports locally, and keeps the refusal for the rest of the session instead of forgetting it after 10 idle minutes.
