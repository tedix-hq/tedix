---
"@tedix/cli": patch
---

`tedix login` to Tedix Connect now works when your account already gave consent. In that case the sign-in page skips the organization choice, and the CLI used to stop with "Tedix Connect returned no valid selected organizations. Credentials were not saved." The CLI now accepts that sign-in, asks Connect which organizations it covers, and saves them so `--organization` and the Tedix app keep working. This also fixes "Enable tasks on this Mac" in the Tedix app for such accounts.
