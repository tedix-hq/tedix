---
"@tedix/cli": patch
---

Honor the per-Work exact executor+model requirement an owner sets through the supported Work specification (`update_work_item_specification` with `laneDispatch: { "state": "ready", "executor": "<executor>", "model": "<exact model>" }`). A pinned item's supporting dispatcher routes it to the declared executor and model — the requirement supersedes the assigned executor and any local `workModels` pin — a named lane on a different harness skips it, and the server still refuses admission to an external Agent-Session reporting anything else. Work with no requirement is unchanged.
