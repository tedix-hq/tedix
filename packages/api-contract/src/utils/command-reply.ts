import { sessionDestination } from "./session-destinations";
/** A successful machine command can return a run receipt instead of plain
 * output. Keep its answer as inert text, with local destinations in Details.
 * Decode before bounding the display text so a long receipt stays readable. */
export function commandReply(output: string) {
	const match = /^Exit code 0\s+(\{[\s\S]*\})$/.exec(output.trim());
	if (!match) return;
	let run;
	try {
		run = JSON.parse(match[1]!);
	} catch {
		return;
	}
	if (
		run?.status !== "completed" ||
		run.error != null ||
		typeof run.threadId !== "string" ||
		(typeof run.runId !== "string" && !sessionDestination(run.sessionUrl)) ||
		typeof run.reply !== "string" ||
		!run.reply.trim()
	)
		return;
	const details = new Set<string>(["Exit code 0"]);
	const text = run.reply
		.trim()
		.slice(0, 2000)
		.toWellFormed()
		.replace(
			/\[([^\]\n]+)\]\(<(\/[^>\n]+)>\)/g,
			(_link: string, label: string, path: string) => {
				details.add(path);
				return label;
			},
		);
	return {
		text: text + (run.reply.trim().length > 2000 ? "…" : ""),
		details: [...details],
	};
}
