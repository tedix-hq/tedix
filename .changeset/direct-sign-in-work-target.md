---
"@tedix/cli": patch
---

Work commands and runners now work with a sign-in made directly to one organization, such as the one the Tedix app creates on a new Mac. Passing `--organization` for that organization is accepted; another organization is still refused, and the message names the one you are signed in to.
