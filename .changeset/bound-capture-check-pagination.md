---
"@tedix/cli": patch
---

`tedix capture check` stops with an error if the server repeats a cursor and reports truncated results if more stored events remain after 50 pages.
