---
"@tedix/cli": patch
---

Runners now save the routing ladder step on every Attempt Clef routes. Before, when Clef kept a task on the same tool, the runner started the task before it could read Clef's choice, so the Attempt saved no step. If a reviewed run then failed, Clef could choose a reviewed run again instead of moving on to splitting the task or asking the owner.
