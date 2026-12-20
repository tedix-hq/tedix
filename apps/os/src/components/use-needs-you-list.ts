import { useQueries, useQuery } from "@tanstack/react-query";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { deckInteractionKind } from "@tedix/api-contract/utils/deck-routing";
import { useMemo } from "react";
import { plainAskerName } from "@/lib/plain-decision-text";
import { projectDetailQueryOptions } from "@/lib/query-options/projects";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import {
	workItemListQueryOptions,
	workTriageQueryOptions,
} from "@/lib/query-options/work";
import { useDeckCount } from "@/lib/use-deck-count";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { defaultWorkApps, useWorkApps } from "@/lib/use-work-apps";
import {
	type ApprovalsView,
	type NeedsYouType,
	workGroupScopeFilters,
	workHref,
	type WorkHomeSearch,
	workTitleFilter,
} from "@/lib/work-home-search";
import { interactionSubject } from "@/lib/work-interaction-display";

export const NEEDS_YOU_LABELS: Record<NeedsYouType, string> = {
	decisions: "Decisions",
	approvals: "Approvals",
	questions: "Questions",
	proposed: "Proposed work",
};
/** One row is one thing, so its type badge is singular. */
export const TYPE_LABELS: Record<NeedsYouType, string> = {
	decisions: "Decision",
	approvals: "Approval",
	questions: "Question",
	proposed: "Proposed",
};

export const APPROVALS_VIEW_LABELS: Record<ApprovalsView, string> = {
	waiting: "Waiting",
	auto: "Automatic rules",
	history: "History",
};

export const SORT_LABELS = {
	recent: "Most recent",
	blocked: "Most Work blocked",
};

type NeedsYouRow = {
	key: string;
	type: NeedsYouType;
	title: string;
	detail: string | null;
	at: string | null;
	href: string;
	blockedWorkItems?: { id: string; title: string }[];
};

export function compareNeedsYouByBlockedWork(a: NeedsYouRow, b: NeedsYouRow) {
	return (b.blockedWorkItems?.length ?? 0) - (a.blockedWorkItems?.length ?? 0);
}

function needsYouSortTime(at: NeedsYouRow["at"]): number {
	const time = Date.parse(at ?? "");
	// Keep undated rows ahead of even the latest valid date.
	return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

/**
 * Everything that waits for the signed-in person, as one list: the Decisions
 * queue (decisions, approvals and questions, the same cards and count as the
 * sidebar badge) plus proposed work for those who may accept it.
 */
export function useNeedsYouList(search: WorkHomeSearch = {}) {
	const { apps, pending, failed, truncated, retry: retryApps } = useWorkApps();
	const installed = apps.find((app) => app.role === "deck");
	const config = DecisionDeckConfigSchema.safeParse(
		installed
			? installed.manifest.config
			: !pending && !failed && !truncated
				? defaultWorkApps.deck.config
				: undefined,
	);
	const queue = useDeckCount(config.success ? config.data : undefined);
	const role = useOsOperationalContext().data?.authority?.role;
	const mayDecideProposed = role === "owner" || role === "admin";
	const title = workTitleFilter(search.q)?.toLowerCase();
	const scoped = Boolean(search.group || title);
	const groupScope = workGroupScopeFilters(search.group);
	const group = useQuery({
		...workMapQueryOptions(12, groupScope),
		enabled: Boolean(search.group),
	});
	const proposed = useQuery({
		...workTriageQueryOptions(),
		enabled: mayDecideProposed && !scoped,
	});
	const scopedProposed = useQuery({
		...workItemListQueryOptions({
			...groupScope,
			disposition: "proposed",
			titleContains: title,
			limit: 100,
		}),
		enabled: mayDecideProposed && scoped,
	});
	const proposedRows = scoped ? scopedProposed.data?.data : proposed.data?.data;
	const proposalsQuery = scoped ? scopedProposed : proposed;
	const projectIds = new Set<string>();
	for (const row of queue.requests) {
		const id = row.workItem?.projectId ?? row.request.projectId;
		if (id) projectIds.add(id);
	}
	for (const row of queue.work) {
		if (row.workItem.projectId) projectIds.add(row.workItem.projectId);
	}
	if (mayDecideProposed) {
		for (const row of proposedRows ?? []) {
			if (row.projectId) projectIds.add(row.projectId);
		}
	}
	const projectNameEntries = useQueries({
		queries: Array.from(projectIds, projectDetailQueryOptions),
		combine: (results) =>
			results.flatMap(({ data }) =>
				data ? [[data.id, data.name] as const] : [],
			),
	});
	const rows = useMemo(() => {
		const list: NeedsYouRow[] = [];
		const projectNames = new Map(projectNameEntries);
		const members = new Set(group.data?.items.map((item) => item.id));
		for (const row of queue.requests) {
			const blockers = search.group
				? row.blockedWorkItems?.filter((item) => members.has(item.id))
				: row.blockedWorkItems;
			const subject = interactionSubject(row.request);
			if (
				search.group &&
				!members.has(row.workItem?.id ?? "") &&
				!blockers?.length &&
				!(
					row.request.caseId &&
					search.group === row.request.caseId &&
					!row.request.workItemId
				)
			)
				continue;
			if (
				title &&
				!subject.toLowerCase().includes(title) &&
				!row.workItem?.title.toLowerCase().includes(title) &&
				!blockers?.some((item) => item.title.toLowerCase().includes(title))
			)
				continue;
			const kind = deckInteractionKind(row.request.kind, row.request.metadata);
			const projectId = row.workItem?.projectId ?? row.request.projectId;
			const project = projectId ? projectNames.get(projectId) : undefined;
			list.push({
				key: `request:${row.request.id}`,
				// An approval-kind request opens in the Decisions deck, not on the
				// Approvals tab (runtime approvals, Work-start proposals), so it is
				// counted where it can be found.
				type: kind === "question" ? "questions" : "decisions",
				title: subject,
				// The project says what it is about; who asked only when there is none.
				detail: project ?? (row.askedBy ? plainAskerName(row.askedBy) : null),
				at: row.request.requestedAt,
				href: `/work/interactions/${row.request.id}`,
				blockedWorkItems: blockers?.length ? blockers : undefined,
			});
		}
		for (const row of queue.work) {
			if (search.group && !members.has(row.workItem.id)) continue;
			if (title && !row.workItem.title.toLowerCase().includes(title)) continue;
			list.push({
				key: `proposal:${row.proposal.id}`,
				type: "approvals",
				title: `Start “${row.workItem.title}”`,
				detail: row.workItem.projectId
					? (projectNames.get(row.workItem.projectId) ?? null)
					: null,
				at: row.proposal.requestedAt,
				href: workHref({
					tab: "needs-you",
					type: "approvals",
					proposal: row.proposal.id,
				}),
			});
		}
		for (const row of queue.approvals.data?.data ?? []) {
			if (
				search.group ||
				(title && !row.description.toLowerCase().includes(title))
			)
				continue;
			list.push({
				key: `approval:${row.id}`,
				type: "approvals",
				title: row.description,
				detail: null,
				at: row.createdAt,
				href: workHref({
					tab: "needs-you",
					type: "approvals",
					approval: row.id,
				}),
			});
		}
		if (!scoped && queue.factoryCount > 0)
			list.push({
				key: "factory-cards",
				type: "decisions",
				title: `${queue.factoryCount} ${queue.factoryCount === 1 ? "result" : "results"} from scheduled work to review`,
				detail: null,
				at: null,
				href: workHref({ tab: "needs-you", type: "decisions" }),
			});
		if (mayDecideProposed)
			for (const item of proposedRows ?? []) {
				const snoozedUntil = item.metadata?.triageSnoozedUntil;
				if (
					scoped &&
					typeof snoozedUntil === "string" &&
					Date.parse(snoozedUntil) > Date.now()
				)
					continue;
				list.push({
					key: `proposed:${item.id}`,
					type: "proposed",
					title: item.title,
					detail: item.projectId
						? (projectNames.get(item.projectId) ?? null)
						: null,
					at: item.createdAt,
					href: `/work/items/${item.id}`,
				});
			}
		return list.sort((a, b) => {
			const byTime = needsYouSortTime(b.at) - needsYouSortTime(a.at);
			if (byTime !== 0) return byTime;
			if (a.key < b.key) return -1;
			if (a.key > b.key) return 1;
			return 0;
		});
	}, [
		queue.requests,
		queue.work,
		queue.approvals.data,
		queue.factoryCount,
		proposedRows,
		group.data,
		search.group,
		title,
		scoped,
		mayDecideProposed,
		projectNameEntries,
	]);
	// Without a project the queue lists unfiled proposals; every queue counts.
	const proposedTotal = scoped
		? rows.filter((row) => row.type === "proposed").length
		: mayDecideProposed && proposed.data
			? proposed.data.queues.reduce((sum, row) => sum + row.count, 0)
			: 0;
	const counts: Record<NeedsYouType, number> = {
		decisions: 0,
		approvals: 0,
		questions: 0,
		proposed: proposedTotal,
	};
	for (const row of rows)
		if (row.type !== "proposed")
			counts[row.type] += row.key === "factory-cards" ? queue.factoryCount : 1;
	const total =
		counts.decisions + counts.approvals + counts.questions + counts.proposed;
	return {
		rows,
		counts,
		total,
		scoped,
		more:
			queue.more ||
			(Boolean(search.group) && group.data?.truncated === true) ||
			(scoped &&
				mayDecideProposed &&
				scopedProposed.data?.pagination.hasMore === true),
		ready:
			config.success &&
			!queue.queuePending &&
			(!search.group || !group.isPending) &&
			(!mayDecideProposed || !proposalsQuery.isPending),
		failed:
			(!pending && !config.success) ||
			queue.queueFailed ||
			(Boolean(search.group) && group.isError) ||
			(mayDecideProposed && proposalsQuery.isError),
		retry: () => {
			if (config.success) void queue.refetch();
			else retryApps();
			if (search.group) void group.refetch();
			if (mayDecideProposed) void proposalsQuery.refetch();
		},
	};
}
