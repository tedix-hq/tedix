import type { ActivityItem } from "@tedix/api-contract/schemas/execution-drilldown-schemas";
import type { HistoryEntry } from "@/components/activity-history-entry";
import { plainApprovalTitle } from "@/lib/approval-titles";

function isAnonymousAuthChallenge(item: ActivityItem): boolean {
	return (
		item.securityDecision.disposition === "denied" &&
		item.actor.type === "anonymous" &&
		(item.securityDecision.denialReason === "authentication_required" ||
			item.errorCode === "authentication_required")
	);
}

/** Tool calls an agent or person made, from the audit log. */
export function actionHistoryEntries(
	items: readonly ActivityItem[],
): HistoryEntry[] {
	return items
		.filter((item) => !isAnonymousAuthChallenge(item))
		.map((item, index) => {
			const denied = item.securityDecision.disposition === "denied";
			const tool = item.tool?.title ?? item.tool?.label ?? item.toolName;
			return {
				key: `action:${item.traceId ?? item.executionId ?? index}:${item.timestamp}:${index}`,
				filter: "actions",
				status: denied
					? { label: "Blocked", tone: "warning" }
					: item.success
						? { label: "Done", tone: "secondary" }
						: { label: "Failed", tone: "error" },
				title: tool
					? plainApprovalTitle(tool, { appSlug: item.tool?.appSlug })
					: plainApprovalTitle(item.action),
				who: (item.agent ?? item.subject ?? item.actor).label || null,
				where: item.app?.label ?? item.tool?.appLabel ?? null,
				how: denied
					? `Stopped before it ran: ${item.securityDecision.denialReason ?? "access was not allowed"}. Ask the requester to check access before trying again.`
					: item.success
						? null
						: `The call failed${item.errorCode ? ` (${item.errorCode})` : ""}. Check the app activity before asking the agent to try again.`,
				at: item.timestamp,
				href: item.app?.id
					? { label: "Open app", to: `/apps/${item.app.id}/analytics` }
					: null,
			};
		});
}
