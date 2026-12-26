import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useQueries, useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import { calendarAccountInput } from "./calendar-resource-picker";
import {
	calendarSkillReady,
	declaredCalendarTools,
	grantCoversCalendar,
	type CalendarAction,
	type BoundCalendarResource,
	type Configuration,
} from "./calendar-coordinator-readiness";

export function useCalendarCoordinatorData({
	workspaceId,
	configuration,
	workerId,
	skillId,
	reviewedRevision,
	resourceIds,
	actions,
}: {
	workspaceId: string;
	configuration: Configuration | null;
	workerId: string;
	skillId: string;
	reviewedRevision: number | null;
	resourceIds: string[];
	actions: CalendarAction[];
}) {
	const resourcesQuery = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const configurations = useQuery({
		...osQuery.calendarCoordinator.list.queryOptions({
			input: { workspaceId },
		}),
		retry: false,
	});
	const accounts = useQuery({
		...osQuery.calendarCoordinator.supportedAccounts.queryOptions({
			input: { scope: "user" },
		}),
		retry: false,
	});
	const tenantAccounts = useQuery({
		...osQuery.calendarCoordinator.supportedAccounts.queryOptions({
			input: { scope: "tenant" },
		}),
		retry: false,
	});
	const tedis = useQuery(tediRosterQueryOptions(100, { status: "active" }));
	const grants = useQuery({
		...osQuery.personalResourceDelegations.list.queryOptions({
			input: { limit: 100 },
		}),
		retry: false,
	});
	const skills = useQuery({
		...osQuery.skills.listByOrg.queryOptions({
			input: { tediId: workerId, limit: 100, summary: false },
		}),
		enabled: Boolean(workerId),
	});
	const skillQuery = useQuery({
		...skillDetailQueryOptions(skillId),
		enabled: Boolean(skillId),
	});
	const skill = skillQuery.data?.entry;
	const resources = (resourcesQuery.data?.items ?? []).filter(
		(resource) =>
			resource.status === "active" && resource.resourceType === "calendar",
	) as BoundCalendarResource[];
	const selected = resources.filter((resource) =>
		resourceIds.includes(resource.id),
	);
	const allAccounts = [
		...(accounts.data ?? []),
		...(tenantAccounts.data ?? []),
	];
	const calendarChecks = useQueries({
		queries: selected.map((resource) => {
			const account = allAccounts.find(
				(row) =>
					row.connectionInstanceId === resource.connectionInstanceId &&
					row.providerId === resource.providerId &&
					row.connectionScope === resource.connectionScope,
			);
			return {
				...osQuery.calendarCoordinator.listCalendars.queryOptions({
					input: account
						? calendarAccountInput(account)
						: {
								adapter: "google",
								providerId: "unselected",
								connectionScope: "user",
								connectionInstanceId: "00000000-0000-4000-8000-000000000000",
							},
				}),
				enabled: Boolean(account),
				retry: false,
			};
		}),
	});
	const calendarsReady =
		selected.length >= 2 &&
		calendarChecks.every((check, index) => {
			const calendar = check.data?.calendars.find(
				(item) => item.id === selected[index]?.providerResourceId,
			);
			return (
				check.isSuccess &&
				calendar?.canRead &&
				calendar.canWrite &&
				(!(actions.includes("update") || actions.includes("delete")) ||
					calendar.conditionalWrites)
			);
		});
	const status = useQuery({
		...osQuery.calendarCoordinator.status.queryOptions({
			input: {
				id: configuration?.id ?? "00000000-0000-4000-8000-000000000000",
			},
		}),
		enabled: Boolean(configuration),
		retry: false,
		meta: LIVE_QUERY_META,
	});
	const tools = skill
		? declaredCalendarTools(skill.files?.["SKILL.md"] ?? skill.content)
		: [];
	const workerReady = (tedis.data?.data ?? []).some(
		(worker) =>
			worker.id === workerId &&
			worker.status === "active" &&
			worker.runtimeState !== "archived" &&
			!worker.retiredAt,
	);
	const executable = workerReady && calendarSkillReady(skill, workerId);
	const eligibleSkills = (skills.data?.entries ?? []).filter((entry) =>
		calendarSkillReady(entry, workerId),
	);
	const revisionValid = Boolean(skill && reviewedRevision === skill.revision);
	const owned = selected.filter(
		(resource) => resource.connectionScope === "user",
	);
	const bound =
		selected.length >= 2 &&
		selected.every(
			(resource) =>
				resource.connectionInstanceId &&
				(resource.connectionScope !== "user" || resource.personalOwnerUserId) &&
				allAccounts.some(
					(account) =>
						account.connectionInstanceId === resource.connectionInstanceId &&
						account.providerId === resource.providerId &&
						account.connectionScope === resource.connectionScope,
				),
		);
	const accessGranted =
		executable &&
		revisionValid &&
		owned.every((resource) =>
			(grants.data ?? []).some((grant) =>
				grantCoversCalendar(grant, resource, workerId, skillId, actions, tools),
			),
		);
	const relevantGrants = (grants.data ?? []).filter(
		(grant) => grant.workspaceId === workspaceId && !grant.revokedAt,
	);
	return {
		configurations,
		tedis,
		grants,
		skills,
		skill,
		status,
		resources,
		selected,
		allAccounts,
		calendarsReady,
		tools,
		executable,
		eligibleSkills,
		revisionValid,
		owned,
		bound,
		accessGranted,
		relevantGrants,
	};
}
