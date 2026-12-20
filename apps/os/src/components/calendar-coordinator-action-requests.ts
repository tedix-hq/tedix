import type {
	CalendarAccountSelectionSchema,
	ConfigureCalendarsInputSchema,
} from "@tedix/api-contract/schemas/calendar-coordinator";
import type { CreatePersonalResourceDelegation } from "@tedix/api-contract/schemas/personal-resource-delegations";
import type { z } from "zod";
import {
	grantCoversCalendar,
	type BoundCalendarResource,
	type CalendarAction,
	type Configuration,
	type Grant,
} from "./calendar-coordinator-readiness";

export function buildCalendarDelegationRequest({
	workspaceId,
	resource,
	workerId,
	skillId,
	skillRevision,
	actions,
	tools,
	expiresAt,
}: {
	workspaceId: string;
	resource: BoundCalendarResource;
	workerId: string;
	skillId: string;
	skillRevision: number;
	actions: CalendarAction[];
	tools: string[];
	expiresAt: string;
}): CreatePersonalResourceDelegation {
	return {
		workspaceId,
		resourceId: resource.id,
		connectionInstanceId: resource.connectionInstanceId!,
		tediId: workerId,
		skillId,
		skillRevision,
		operations: ["read", "subscribe", ...actions],
		toolIds: tools,
		expiresAt,
	};
}

export function buildCalendarConfigurationRequest({
	workspaceId,
	configuration,
	workerId,
	skillId,
	skillRevision,
	timeZone,
	start,
	days,
	selected,
	accounts,
	deliveryModes,
	grants,
	actions,
	tools,
	now,
}: {
	workspaceId: string;
	configuration: Configuration | null;
	workerId: string;
	skillId: string;
	skillRevision: number;
	timeZone: string;
	start: Date;
	days: number;
	selected: BoundCalendarResource[];
	accounts: z.infer<typeof CalendarAccountSelectionSchema>[];
	deliveryModes: Record<string, "push" | "poll">;
	grants: Grant[];
	actions: CalendarAction[];
	tools: string[];
	now: number;
}): z.input<typeof ConfigureCalendarsInputSchema> {
	return {
		...(configuration ? { id: configuration.id } : {}),
		workspaceId,
		expectedRevision: configuration?.revision ?? 0,
		tediId: workerId,
		skillId,
		skillRevision,
		timeZone,
		windowMode: "rolling",
		rollingDays: days,
		window: {
			start: start.toISOString(),
			end: new Date(start.getTime() + days * 86400000).toISOString(),
		},
		calendars: selected.map((resource) => {
			const account = accounts.find(
				(row) => row.connectionInstanceId === resource.connectionInstanceId,
			);
			if (!account)
				throw new Error(`Reconnect the account for ${resource.name} first.`);
			return {
				adapter: account.adapter,
				providerId: resource.providerId,
				connectionScope: resource.connectionScope,
				connectionInstanceId: resource.connectionInstanceId!,
				calendarId: resource.providerResourceId,
				workspaceResourceId: resource.id,
				key: resource.id,
				deliveryMode: deliveryModes[resource.id] ?? "push",
				delegationId:
					resource.connectionScope === "user"
						? grants.find((grant) =>
								grantCoversCalendar(
									grant,
									resource,
									workerId,
									skillId,
									actions,
									tools,
									now,
								),
							)?.id
						: undefined,
			};
		}),
	};
}
