const technical =
	/^(?:all )?tests?[: ]|\b(?:[a-f\d]{7,40}|\d+ tests?|CI|commit|pushed|type-check)\b|https?:\/\/|`/i;
/** Quote the run report. A successful run, commit or test never establishes deployment. */
export function workResult(summary: string | null | undefined) {
	const changes: string[] = [];
	const live: string[] = [];
	const checks: string[] = [];
	const actions: string[] = [];
	const next: string[] = [];
	const prose: string[] = [];
	for (const raw of summary?.split(/\r?\n/) ?? []) {
		const line = raw
			.trim()
			.replace(/^[-*] /, "")
			.replace(/^\*\*([^*]+)\*\*/, "$1")
			.trim();
		if (!line) continue;
		const labeled =
			/^(what changed|result|live|deployment|not checked|still unverified|action needed|action required|next step):\s*(.+)$/i.exec(
				line,
			);
		if (labeled) {
			const key = labeled[1]!.toLowerCase();
			const value = labeled[2]!;
			if (key === "what changed" || key === "result") {
				if (!technical.test(value)) changes.push(value);
			} else if (key === "live" || key === "deployment") live.push(value);
			else if (key.startsWith("action")) actions.push(value);
			else if (key === "next step") next.push(value);
			else checks.push(value);
			continue;
		}
		if (/^(?:build details|logs?|evidence|run id|branch|diff)\b/i.test(line))
			continue;
		for (const sentence of line.split(/(?<=[.!?])\s+(?=[A-Z])/)) {
			// Older reports often give the release and checks alongside a revision.
			const release =
				/^(?:landed [a-f\d]{7,40}, )?live(?: (?:on|in) [a-f\d]{7,40})?(?:, (checked (?:at|on) [\w -]+))?\.?$/i.exec(
					sentence,
				);
			if (release) {
				live.push(release[1] ? `Live, ${release[1]}.` : "Live");
				continue;
			}
			if (
				/\b(?:unverified|not (?:yet )?(?:checked|verified|tested))\b/i.test(
					sentence,
				)
			)
				checks.push(sentence);
			else if (
				/^(?:deployment |production pending|not (?:yet )?(?:live|deployed)|deployed to |live in production)/i.test(
					sentence,
				)
			)
				live.push(sentence);
			else if (
				/^(?:you need to |please |no action (?:is )?(?:needed|required))/i.test(
					sentence,
				)
			)
				actions.push(sentence);
			else if (!technical.test(sentence)) prose.push(sentence);
		}
	}
	return {
		change: changes.join(" ") || prose[0],
		live: live.join(" "),
		checks: checks.join(" "),
		action: actions.join(" "),
		next: next.join(" "),
	};
}
