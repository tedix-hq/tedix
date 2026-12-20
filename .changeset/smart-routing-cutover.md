---
"@tedix/cli": patch
---

Update the API before upgrading runners. Runners now use allowance pacing without falling back to configured order. Owner settings preserve inherited reserves and an explicit zero turns off weekly pacing. Runners migrate shared hosted OpenCode credits when only one provider is configured and hold ambiguous balances for review.
