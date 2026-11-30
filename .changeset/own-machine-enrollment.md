---
"@tedix/cli": patch
---

Runner enrollment on the owner's own machine no longer waits on a person when the organization's Auto rule applies: the CLI names its machine in the enrollment request, and the server decides automatically when that machine already reports this owner's lanes and the scopes match an existing runner identity. A lane whose preparation fails after its thread-host thread was allocated now reuses that thread instead of leaving a new idle thread on every retry, and a parked runner enrollment suggests approve rather than reject.
