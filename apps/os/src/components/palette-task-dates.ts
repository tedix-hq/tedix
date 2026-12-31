import { relativeTime } from "@/lib/time";

export function taskStateLabel(task: {
	disposition: string;
	completedAt: string | null;
}) {
	if (task.disposition === "completed")
		return task.completedAt ? `Done ${relativeTime(task.completedAt)}` : "Done";
	return task.disposition === "cancelled" ? "Cancelled" : "Open";
}

/** The date and state of a content match, and a replacement only when one is recorded. */
export function taskMatchFacts(match: {
	commentId: string | null;
	at: string;
	disposition: string;
	completedAt: string | null;
	replacedBy: { title: string; at: string } | null;
}) {
	const state = taskStateLabel(match);
	return [
		match.commentId
			? `Comment ${relativeTime(match.at)}`
			: `Created ${relativeTime(match.at)}`,
		match.commentId
			? `Task ${state[0]!.toLowerCase()}${state.slice(1)}`
			: state,
		match.replacedBy
			? `Replaced by “${match.replacedBy.title}” ${relativeTime(match.replacedBy.at)}`
			: "",
	]
		.filter(Boolean)
		.join(" · ");
}
