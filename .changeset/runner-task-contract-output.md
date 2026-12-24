---
"@tedix/cli": patch
---

Local runners can complete Work that has a task contract. The brief shows the required output, the agent returns it as `taskOutput`, and the runner sends it with the token use, cost and errors it measured. A missing or wrong output gets one correction turn. Tokens read from the provider's cache no longer count toward a contract's token limit; they still count toward its cost limit.
