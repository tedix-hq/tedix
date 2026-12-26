import type { WorkNotice } from "@tedix/api-contract/schemas/workspace-work-chat";
import { SURFACE_NAME } from "@tedix/api-contract/utils/finished-work-reply";

const place = (surface = "") => SURFACE_NAME[surface] ?? surface;

/**
 * The sentences a ship-and-verify run saved before its notices carried links
 * and details of their own. Each ends with the path of the Work Item to open.
 * `step` names that link when it is a Check or repair, not the task itself.
 */
const SAVED: {
	pattern: RegExp;
	step?: string;
	read: (first?: string, second?: string) => WorkNotice;
}[] = [
	{
		pattern: /^Stopped the ship and verify request\. /,
		read: () => ({
			text: "This request was stopped before it was confirmed live. You can ask here to start it again.",
		}),
	},
	{
		pattern:
			/^Closed without an independent live result\. Review the closeout at /,
		read: () => ({
			text: "This task was closed, but no independent Check confirmed that it works live. Look at how it was closed before you rely on it.",
		}),
	},
	{
		pattern: /^A reviewer must approve the delivery at /,
		read: () => ({
			text: "This change is ready and waits for a reviewer to approve it on the Work Item.",
		}),
	},
	{
		pattern:
			/^Ship has not confirmed (\S+) on ([\w-]+)\. Check the serving revision and Ship receipt at /,
		step: "Open Check",
		read: (commit, surface) => ({
			text: `This change is on main, but Tedix could not confirm that it is live in ${place(surface)}. It may not work there yet.`,
			details: [`Commit waiting for release: ${commit}`],
		}),
	},
	{
		pattern:
			/^A runner needs (.+) to continue\. Review the missing capability at /,
		step: "Open Check",
		read: (access) => ({
			text: "This task cannot continue until a runner has the access it is missing.",
			details: [`Missing access: ${access}`],
		}),
	},
	{
		pattern:
			/^The repair limit was reached\. The owner must review the remaining findings and decide whether to resume /,
		step: "Open repair",
		read: () => ({
			text: "This change still has problems after the allowed number of repairs. Its owner must decide whether to try again.",
		}),
	},
	{
		pattern:
			/^The independent Check is on hold\. Review its last attempt and requeue it when the missing evidence or access is available: /,
		step: "Open Check",
		read: () => ({
			text: "The independent Check is on hold. It can run again once the evidence or access it is missing is available.",
		}),
	},
	{
		pattern: /^Dispatch is on hold\. Review the runner or repair decision at /,
		step: "Open Check",
		read: () => ({
			text: "This task is on hold. Its owner must decide how it continues.",
		}),
	},
	{
		pattern:
			/^Live verification on ([\w-]+) is still open\. Inspect the current run and its prerequisites at /,
		step: "Open Check",
		read: (surface) => ({
			text: `This change has not been confirmed live in ${place(surface)} in the time set for it. The Work Item shows what it is waiting for.`,
		}),
	},
];

/**
 * Shows a saved ship-and-verify sentence the way new notices read: plain words,
 * named links, and the release ID in the closed details. The saved text itself
 * stays as it is. Undefined for every other text.
 */
export function savedVerificationNotice(
	text: string,
	workItemId: string,
): WorkNotice | undefined {
	const verified =
		/^Verified on ([\w-]+) at (\S+)\. Evidence: (\/work\/items\/[\w-]+)\. Task: \/work\/items\/([\w-]+)$/.exec(
			text,
		);
	if (verified) {
		const [, surface, sha, evidence, task] = verified;
		if (task !== workItemId) return;
		return {
			text: `This change is live in ${place(surface)}, and you can use it now. An independent Check tried it there and it passed.`,
			links: [{ label: "View evidence", href: evidence! }],
			details: [`Release on ${surface}: ${sha}`],
		};
	}
	const path = /\/work\/items\/([\w-]+)$/.exec(text);
	if (!path) return;
	const sentence = text.slice(0, path.index);
	for (const { pattern, step, read } of SAVED) {
		const found = pattern.exec(sentence);
		if (found?.[0].length !== sentence.length) continue;
		const other = path[1] !== workItemId;
		if (other && !step) return;
		return {
			...read(found[1], found[2]),
			...(other ? { links: [{ label: step!, href: path[0] }] } : {}),
		};
	}
	return;
}
