---
"@tedix/cli": patch
---

Run Antigravity and Devin turns through one shared ACP client, keeping each session process open for follow-up turns. Negotiate resume support, cancel through ACP before stopping the process, and exclude open tools and requests from prompt inactivity.

Preserve command and message steps and cost-limit enforcement when Antigravity uses an ACP executable.

Keep the ACP process and private session configuration through dispatcher follow-up turns, and close them when the Attempt ends. Stop and urgent follow-up requests use ACP cancellation before process termination.
