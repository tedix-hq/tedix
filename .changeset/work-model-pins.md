---
"@tedix/cli": patch
---

Add `workModels` to the dispatcher routing policy: exact per-Work-item native model pins of the form `{ "workItemId": "<uuid>", "executor": "<executor>", "model": "<exact model>" }`. An entry applies only when the Work item id and the assigned executor both match; a pinned item refuses every other executor's route instead of running an unpinned model, and the native session's reported model is verified before admission and again on resume, so a retained session on a different model is replaced rather than continued. Work with no pin, executor health signals, Clef and failover behavior are unchanged.
