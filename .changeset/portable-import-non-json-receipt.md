---
"@tedix/cli": patch
---

`tedix tedi <slug> import` now names the section when an upload returns a success status with a body that is not JSON, such as an HTML page, instead of failing with a bare JSON parse error.
