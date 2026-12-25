---
"@tedix/cli": patch
---

Runners keep working while the Tedix app on a Mac is updated. The host agent goes on for up to five minutes after the app closes and hands its runners to the one the new version starts. A runner asked to stop now exits within about 10 seconds even in the middle of a long check for Work, and its replacement starts within seconds of its exit.
