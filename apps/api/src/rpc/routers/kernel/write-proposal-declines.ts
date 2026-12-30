import { plannerDeclineCodeFrom } from "./write-planner-decline";
import type { KernelWriteProposalDeclined } from "./write-proposal";

/**
 * The factory tool's refusal from a failed dry run, as one bounded sentence.
 * It is our own validation text (for example a missing Workspace), so the
 * operator can fix the request; the trace suffix and error code are dropped.
 */
export function factoryDryRunReason(result: unknown): string | undefined {
	const content = (result as { content?: unknown } | null)?.content;
	const text = Array.isArray(content)
		? content.find(
				(part): part is { type: "text"; text: string } =>
					(part as { type?: unknown })?.type === "text" &&
					typeof (part as { text?: unknown }).text === "string",
			)?.text
		: undefined;
	const message = text
		?.match(
			/(?:BAD_REQUEST|CONFLICT|NOT_FOUND|FORBIDDEN): ([^\n]*?)(?: — \{|$)/,
		)?.[1]
		?.trim();
	if (!message) return undefined;
	return message.length > 300 ? `${message.slice(0, 297)}...` : message;
}

/**
 * Produce an honest one-liner when a propose_tool_write route was internally
 * declined — the write moat held, nothing was created or sent, and the
 * operator deserves an accurate message instead of the planner's optimistic
 * "Confirm and I'll prepare it for approval" text.
 *
 * Each `stage` maps to a specific, actionable line. Pure and side-effect-free.
 */
export function renderWriteDeclined(
	declined: KernelWriteProposalDeclined,
	route: {
		toolIntent?: { appSlug?: string | null; capability?: string | null } | null;
	},
): string {
	const appSlug = route.toolIntent?.appSlug?.trim();
	const app = appSlug?.replaceAll("-", " ") || "that app";
	switch (declined.stage) {
		case "factory_preview":
			return `${declined.preview}\nPreview only. No factory was created or activated; no approval was requested.`;
		case "canonical_unavailable":
			return "Home couldn't confirm the Work-creation tool for this workspace. No Work item was created. Retry, or ask the workspace owner to check the connection.";
		case "address_uncallable":
			return `That tool in ${app} has a web address that can't be called, so I didn't ask for approval and nothing was sent. Ask the app's owner to correct the tool's address.`;
		case "edit_target_unreadable":
			return "I could not read the file this change is for, so nothing was changed. Try again.";
		case "edit_target_ambiguous": {
			const named = declined.editTargetMatches;
			const sheets = (named?.matches ?? []).map(
				(match) =>
					`- ${match.workspaceName ?? "No workspace"}, last changed ${match.updatedAt.slice(0, 10)}: [Open sheet](/outputs/${match.outputId})`,
			);
			return `More than one sheet is titled "${named?.title}". Which one should I change? Nothing was changed yet.\n${sheets.join("\n")}`;
		}
		case "no_provider":
		case "no_write_tools":
			return `I can't update ${app} from this chat yet. Ask me to delegate this to a tedi with access.`;
		case "planner_declined":
			if (declined.invalidFields?.length)
				return `What values should I use for these required or invalid fields: ${declined.invalidFields.join(", ")}? Nothing was created or sent.`;
			if (route.toolIntent?.capability === "work_items.create") {
				// Name the real reason from the planner's closed code; its free-text
				// reasoning is model output and never reaches the operator.
				const code = plannerDeclineCodeFrom(declined.detail);
				if (code === "multiple_writes")
					return "This asks for Work items together with a different change. Send the other change as its own message; Work items alone can be created together. Nothing was created.";
				if (code === "missing_content")
					return "I couldn't prepare this Work item: give it a title (and a description if you want one) in this message. Nothing was created.";
				return "I couldn't prepare this Work item. Check its required fields and destination: use the existing project's current name or link, an objective, or a parent Work item. A workspace name or prose purpose alone may not identify that destination. Nothing was created.";
			}
			return `I couldn't prepare that change in ${app}; nothing was created or sent. Tell me what should be added or changed, and where.`;
		case "validation_failed":
			if (declined.detail === "Selected write access denied")
				return `Home doesn't have permission to make that change in ${app}. No approval was requested and nothing changed.`;
			if (declined.detail === "Selected write schema is unavailable")
				return `Home couldn't verify which fields ${app} accepts for this change. No approval was requested and nothing changed.`;
			if (declined.reason)
				return `I couldn't set up that factory: ${declined.reason} Nothing was created.`;
			return `I need a few more specifics to update ${app}; nothing was created or sent. Tell me which item to change and the values to use.`;
		case "missing_inputs":
			return `I need a few more specifics to update ${app}; nothing was created or sent. Tell me which item to change and the values to use.`;
		default:
			// error or any unknown future stage — safe, non-promising generic
			return `I couldn't prepare that ${app} change — nothing was created or sent.`;
	}
}
