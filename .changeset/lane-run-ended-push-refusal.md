---
"@tedix/cli": patch
---

A runner lane whose credential has not been renewed for more than five minutes now says its run has ended instead of asking to retry shortly. This happens when a run is stopped while its push still waits in the local push queue; the push gate now refuses such a push at once instead of waiting a minute for a renewal that will not come.
