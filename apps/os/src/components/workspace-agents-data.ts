import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useQueries, useQuery } from "@tanstack/react-query";
import { WORKSPACE_TEDI_RESOURCE } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useContext, useEffect, useMemo, useState } from "react";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import {
	skillDetailQueryOptions,
	skillRunsQueryOptions,
} from "@/lib/query-options/skills";
import { isTediId, tediDetailQueryOptions } from "@/lib/query-options/tedis";
import {
	workspaceCollaboratorsQueryOptions,
	workspaceResourcesQueryOptions,
	workspaceSchedulesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	deriveWorkspaceAgents,
	type WorkspaceTedi,
} from "@/lib/workspace-agents";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";

/** Each linked skill's newest runs read for its counts. */
const RUNS_READ = 30;
const MINUTE_MS = 60_000;

export function useWorkspaceAgents(
	workspaceId: string,
	conversations: readonly ConversationSummary[],
) {
	const schedules = useQuery(workspaceSchedulesQueryOptions(workspaceId));
	const resources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const sharing = useQuery(workspaceCollaboratorsQueryOptions(workspaceId));
	const skillIds = useMemo(
		() => (schedules.data?.items ?? []).map((item) => item.skillId),
		[schedules.data?.items],
	);
	const skills = useQueries({ queries: skillIds.map(skillDetailQueryOptions) });
	const tediIdsBySkill = new Map(
		skillIds.map((id, at) => [id, skills[at]?.data?.entry?.tediId ?? null]),
	);
	const directory = useContext(WorkActorDirectoryContext);
	const runs = useQueries({
		queries: skillIds.map((skillId) => ({
			...skillRunsQueryOptions(skillId, undefined, RUNS_READ),
			meta: LIVE_QUERY_META,
		})),
	});
	// "Today" and "5m ago" have to move on in a workspace where nothing changes.
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const timer = setInterval(() => setNow(new Date()), MINUTE_MS);
		return () => clearInterval(timer);
	}, []);

	const tediNames = new Map(
		(resources.data?.items ?? [])
			.filter(
				(row) =>
					row.providerId === WORKSPACE_TEDI_RESOURCE.providerId &&
					row.resourceType === WORKSPACE_TEDI_RESOURCE.resourceType,
			)
			.map((row) => [row.providerResourceId, row.name]),
	);
	for (const collaborator of sharing.data?.collaborators ?? []) {
		if (collaborator.principalKind !== "tedi") continue;
		tediNames.set(
			collaborator.userId,
			collaborator.name ??
				tediNames.get(collaborator.userId) ??
				"Tedi profile unavailable",
		);
	}
	const tediIds = [
		...new Set([
			...tediNames.keys(),
			...[...tediIdsBySkill.values()].filter((id): id is string => Boolean(id)),
			...conversations.flatMap((row) =>
				row.startedBy?.kind === "tedi" && !row.archivedAt
					? [row.startedBy.id]
					: [],
			),
		]),
	];
	const profiles = useQueries({
		queries: tediIds.map((id) => ({
			...tediDetailQueryOptions(id),
			enabled: isTediId(id),
		})),
	});
	const tedis = new Map<string, WorkspaceTedi>(
		tediIds.map((id, at) => {
			const profile = profiles[at]?.data;
			const owner = profile?.ownerUserId
				? directory.get(`user:${profile.ownerUserId}`)?.name
				: null;
			return [
				id,
				{
					name:
						profile?.displayName ||
						profile?.name ||
						tediNames.get(id) ||
						"Tedi profile unavailable",
					avatar: profile?.avatar ?? null,
					owner: profile
						? profile.scope === "organization"
							? "Belongs to the organization"
							: profile.ownerUserId
								? owner
									? `Owned by ${owner}`
									: "Owned by a member"
								: "Owner unavailable"
						: "Owner unavailable",
				},
			];
		}),
	);
	const runsBySkill = new Map(
		skillIds.flatMap((skillId, at) => {
			const data = runs[at]?.data;
			return data ? [[skillId, data.runs] as const] : [];
		}),
	);
	// A skill whose runs did not load must not read as an agent with nothing on.
	const unknown = new Set(
		skillIds
			.filter((_, at) => !runs[at]?.data)
			.map((skillId) =>
				tediIdsBySkill.get(skillId)
					? `tedi:${tediIdsBySkill.get(skillId)}`
					: `skill:${skillId}`,
			),
	);
	const agents = deriveWorkspaceAgents({
		schedules: (schedules.data?.items ?? []).filter(
			(_, at) => skills[at]?.isSuccess,
		),
		runsBySkill,
		conversations,
		tedis,
		tediIdsBySkill,
		now,
	});
	const loading =
		agents.length === 0 &&
		(schedules.isPending ||
			resources.isPending ||
			sharing.isPending ||
			skills.some((row) => row.isPending));
	const empty =
		agents.length === 0 &&
		!loading &&
		!schedules.isError &&
		!resources.isError &&
		!sharing.isError &&
		!skills.some((row) => row.isError);

	return {
		agents,
		now,
		unknown,
		loading,
		empty,
		canInvite: sharing.data?.role === "build",
		tediReads: [resources, sharing],
		skillReads: [schedules, ...skills],
		runReads: runs,
	};
}
