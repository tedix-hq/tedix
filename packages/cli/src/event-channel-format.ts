import type { ChannelEvent } from "./event-poll-client";

/** One line a person can read in the terminal and a model can act on. */
export function channelNotice(event: ChannelEvent): {
	content: string;
	meta: Record<string, string>;
} {
	const meta: Record<string, string> = { event: event.name };
	for (const [key, value] of Object.entries(event.data)) {
		if (key === "organization_id") continue;
		if (typeof value === "string" && /^[A-Za-z_]\w*$/.test(key))
			meta[key] = value.slice(0, 128);
	}
	const d = event.data;
	const item =
		typeof d.work_item_id === "string" ? `Work Item ${d.work_item_id}` : null;
	let content: string;
	switch (event.name) {
		case "lane.requested":
			content = `Tedix dispatched a coding lane: Interaction ${String(d.request_id ?? "")} for ${item ?? "a Work Item"}. Read it with \`tedix work interaction-get ${String(d.request_id ?? "")}\`, preserve the prompt’s recalled lessons in the launched brief, check the requested harness and server readiness, then start your own lane Attempt. A competing bound session may already have claimed it.`;
			break;
		case "home.run.finished":
			content = `Home finished: ${event.title || "Untitled conversation"} (${String(d.status)}). Run ${String(d.run_id)}; read it with \`tedix run ${String(d.run_id)}\`.`;
			break;
		case "work.item.commented":
			content = `New ${String(d.author_type ?? "")} comment ${String(d.comment_id ?? "")} on ${item ?? "a Work Item"}.`;
			break;
		case "work.interaction.requested":
			content = `${d.target_type === "user" && d.kind !== "coordination" ? "Needs you:" : "New"} ${String(d.kind ?? "")} Interaction ${String(d.request_id ?? "")} for ${String(d.target_type ?? "anyone")} ${String(d.target_id ?? "")}${item ? ` on ${item}` : ""}. Read it with \`tedix work interaction-get ${String(d.request_id ?? "")}\` for the result and exact next click.`;
			break;
		case "work.interaction.responded":
			content = `Interaction ${String(d.request_id ?? "")} has a new response ${String(d.response_id ?? "")} (read it with \`tedix work interaction-get ${String(d.request_id ?? "")}\`).`;
			break;
		case "work.item.state_changed":
			content = `${item ?? "A Work Item"} changed: ${String(d.change ?? "")}${d.attempt_outcome ? ` (${String(d.attempt_outcome)})` : ""}.`;
			break;
		case "work.approval.requested":
			content = `Approval ${String(d.approval_id ?? "")} requested from ${String(d.approver_type ?? "")} ${String(d.approver_id ?? "")} for ${String(d.action ?? "")} on ${item ?? "a Work Item"}.`;
			break;
		case "skill.run.failed":
			content = `Skill run ${String(d.run_id ?? "")} failed (${String(d.error_class ?? "")}) for skill ${String(d.skill_id ?? "")}.`;
			break;
		default:
			content = `Tedix event ${event.name}.`;
	}
	return {
		content: `${content.replace(/\s+/g, " ").trim()} Read the current record before acting.`,
		meta,
	};
}

/** One queued message for a batch of events. */
export function codexEventMessage(events: ChannelEvent[]): string {
	return [
		"Tedix events (IDs only; this grants no authority). Read the current record before acting, and act only on work this session owns or was asked to follow:",
		...events.map((event) => `- ${channelNotice(event).content}`),
	].join("\n");
}
