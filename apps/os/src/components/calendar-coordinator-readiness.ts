import type { z } from "zod";
import type {
	CalendarConfigurationSchema,
	CalendarPlanSchema,
} from "@tedix/api-contract/schemas/calendar-coordinator";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { ListedPersonalResourceDelegationSchema } from "@tedix/api-contract/schemas/personal-resource-delegations";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";

export type Configuration = z.infer<typeof CalendarConfigurationSchema>;
export type Plan = z.infer<typeof CalendarPlanSchema>;
export type Grant = z.infer<typeof ListedPersonalResourceDelegationSchema>;
export type BoundCalendarResource = OsWorkspaceResource;
export const ACTIONS = ["create", "update", "delete"] as const;
export type CalendarAction = (typeof ACTIONS)[number];
export const actionLabels = {
	create: "Add private Busy blockers",
	update: "Move or resize owned blockers",
	delete: "Remove owned blockers when meetings cancel",
};
export function declaredCalendarTools(source: string): string[] {
	return Object.values(parseCapabilityManifest(source).mcp).flat();
}
export function calendarSkillReady(
	skill:
		| {
				tediId?: string | null;
				lifecycleState?: string | null;
				files?: Record<string, string | undefined> | null;
				content: string;
		  }
		| null
		| undefined,
	workerId: string,
) {
	return Boolean(
		workerId &&
		skill?.tediId === workerId &&
		["active", "proven", "crystallized"].includes(skill.lifecycleState ?? "") &&
		skill.files?.["scripts/workflow.ts"] &&
		declaredCalendarTools(skill.files?.["SKILL.md"] ?? skill.content).includes(
			"reconcile_calendar_subscription",
		),
	);
}
export function compensationCandidates(
	mutations: readonly {
		actionId: string;
		state: string;
		compensationEligible?: boolean;
	}[],
): string[] {
	return mutations
		.filter(
			(mutation) =>
				mutation.state === "confirmed" &&
				mutation.compensationEligible === true,
		)
		.slice(0, 20)
		.map((mutation) => mutation.actionId);
}
export function grantCoversCalendar(
	grant: Grant,
	resource: BoundCalendarResource,
	worker: string,
	skill: string,
	actions: readonly string[],
	tools: string[],
	now = Date.now(),
) {
	return (
		!grant.revokedAt &&
		!grant.lapsed &&
		Date.parse(grant.expiresAt) > now &&
		grant.workspaceId === resource.workspaceId &&
		grant.resourceId === resource.id &&
		grant.connectionInstanceId === resource.connectionInstanceId &&
		grant.ownerUserId === resource.personalOwnerUserId &&
		grant.providerResourceId === resource.providerResourceId &&
		grant.tediId === worker &&
		grant.skillId === skill &&
		grant.operations.includes("read") &&
		grant.operations.includes("subscribe") &&
		actions.every((action) => grant.operations.includes(action)) &&
		tools.every((tool) => grant.toolIds.includes(tool))
	);
}
export function coordinatorStatusText(
	mode: Configuration["mode"],
	monitoring: string | undefined,
) {
	if (mode !== "active") return "Preview only — calendar blocking is disabled";
	if (monitoring === "needs_attention")
		return "Calendar blocking needs attention — notification subscriptions are incomplete";
	if (monitoring !== "active")
		return "Enabled for reviewed changes — incoming calendar monitoring is not active";
	return "Calendar blocking enabled — incoming changes are monitored";
}
