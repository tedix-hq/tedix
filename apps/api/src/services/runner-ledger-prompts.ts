// Older observers paraphrased the runner's line: a shortened or mistyped
// Attempt ID, "failed attempt <id>", "<id> rejection", or no ID at all.
const resumeAttempt =
	/^Resume Work after (?:(?:failed|expired|rejected|cancelled|incomplete) )?Attempt(?: [0-9a-f]{8}[0-9a-f-]*(?:…|\.\.\.)?)?(?: (?:failed|expired|rejected|rejection|cancelled|incomplete|landed_unverified|waiting_on_user))?(?:\.?$|\. Inspect the current Work and existing changes before editing\.)/i;

/** Matches both a runner resume instruction and the headlines older observers extracted from it. */
export function isRunnerResumeRequest(text: string): boolean {
	return resumeAttempt.test(text.trim());
}

/** Native lane launches, restarts and delivered follow-ups already have a Work Item. */
export function isRunnerLedgerPrompt(text: string): boolean {
	const prompt = text.trimStart();
	return (
		isRunnerResumeRequest(prompt) ||
		/^Work [0-9a-f-]{36}\r?\nAccepted outcome:[\s\S]*?\r?\nProject [0-9a-f-]{36}\r?\nTedix CLI selectors:/im.test(
			prompt,
		) ||
		/^The Tedix app restarted while you were working on Work [0-9a-f-]{36}, so your last turn was cut off\./i.test(
			prompt,
		) ||
		/^Follow-up on Work [0-9a-f-]{36}, sent while this run was in progress\. Continue in the same worktree and session/m.test(
			prompt,
		)
	);
}
