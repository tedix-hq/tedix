import { germanCopy } from "@/shared/os-copy-de";
import {
	hasOsApprovalAuthority,
	isActionableRuntimeApproval,
} from "./chat-approval-authority";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { workspaceChatApprovalsQueryOptions } from "@/lib/workspace-unread";
import { pendingRuleApprovalsQueryOptions } from "@/lib/query-options/rules";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useOmitRefused } from "@/lib/use-omit-refused";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { deckInteractionKind } from "@tedix/api-contract/utils/deck-routing";
import { isBulkReviewableDecision } from "@tedix/api-contract/utils/bulk-decision-review";
import { useMemo } from "react";
import { plainAskerName } from "@/lib/plain-decision-text";
import { projectNameQueryOptions } from "@/lib/query-options/projects";
import { workProposalSummary } from "@/lib/work-proposal-copy";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work-detail";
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
import {
	isUrgentRuntimeApproval,
	deadlineOverdue,
} from "@tedix/api-contract/utils/deck-ask";
import { plainApprovalTitle } from "@/lib/approval-titles";
import { relativeTime } from "@/lib/time";
import { expiryLabel } from "./approval-expiry";
import {
	decisionCaptureSummary,
	interactionSubject,
} from "@/lib/work-interaction-display";

export const NEEDS_YOU_LABELS: Record<NeedsYouType, string> = {
	get decisions() {
		return germanCopy("Decisions", "Entscheidungen");
	},
	get approvals() {
		return germanCopy("Approvals", "Freigaben");
	},
	get questions() {
		return germanCopy("Questions", "Fragen");
	},
	get proposed() {
		return germanCopy("Proposed work", "Vorgeschlagene Aufgaben");
	},
};
/** One row is one thing, so its type badge is singular. */
export const TYPE_LABELS: Record<NeedsYouType, string> = {
	get decisions() {
		return germanCopy("Decision", "Entscheidung");
	},
	get approvals() {
		return germanCopy("Approval", "Freigabe");
	},
	get questions() {
		return germanCopy("Question", "Frage");
	},
	get proposed() {
		return germanCopy("Proposed", "Vorgeschlagen");
	},
};

export const APPROVALS_VIEW_LABELS: Record<ApprovalsView, string> = {
	get waiting() {
		return germanCopy("Waiting", "Wartend");
	},
	get auto() {
		return germanCopy("Automatic rules", "Automatische Regeln");
	},
	get history() {
		return germanCopy("History", "Verlauf");
	},
};

export const SORT_LABELS = {
	get priority() {
		return germanCopy("Priority", "Priorität");
	},
	get recent() {
		return germanCopy("Most recent", "Neueste zuerst");
	},
	get blocked() {
		return germanCopy("Most Work blocked", "Meiste blockierte Aufgaben");
	},
};

type NeedsYouRow = {
	key: string;
	type: NeedsYouType;
	title: string;
	detail: string | null;
	proposalSummary?: string;
	skillRunId?: string;
	at: string | null;
	href: string;
	urgency?: string | null;
	dueAt?: string | null;
	expiresAt?: string | null;
	handoff?: boolean;
	handIn?: boolean;
	blockedWorkItems?: { id: string; title: string }[];
	reviewTarget?: { requestId: string; expectedRequestVersion: number };
};

/** Use recorded urgency and deadlines, never guess from the wording or age. */
export function needsYouPriority(row: NeedsYouRow, now: Date) {
	const due = Date.parse(row.dueAt ?? "");
	const expiry = Date.parse(row.expiresAt ?? "");
	const deadline = Math.min(
		Number.isFinite(due) ? due : Infinity,
		expiry > now.getTime() ? expiry : Infinity,
	);
	const remaining = deadline - now.getTime();
	const soon = remaining <= 86400000;
	let reason = row.urgency === "now" ? germanCopy("Urgent", "Dringend") : null;
	if (soon && deadline === due && row.dueAt)
		reason = deadlineOverdue(row.dueAt, now)
			? "Overdue"
			: "Due " + relativeTime(row.dueAt, now);
	else if (soon && row.expiresAt)
		reason = expiryLabel(row.expiresAt, now).replace(/^e/, "E");
	// An imminent deadline outranks a newly arrived urgent request. Nobody is
	// held up by a proposal, so it always comes last.
	let rank = 4;
	if (row.type === "proposed") rank = 5;
	else if (remaining <= 3600000) rank = 0;
	else if (row.urgency === "now") rank = 1;
	else if (row.blockedWorkItems?.length) rank = 2;
	else if (soon) rank = 3;
	else if (row.urgency === "later") rank = 5;
	return {
		row,
		rank,
		reason,
		deadline,
		canWait: rank === 5,
		priority: rank < 4,
	};
}

export function compareNeedsYouByBlockedWork(a: NeedsYouRow, b: NeedsYouRow) {
	return (b.blockedWorkItems?.length ?? 0) - (a.blockedWorkItems?.length ?? 0);
}

function needsYouSortTime(at: NeedsYouRow["at"]): number {
	const time = Date.parse(at ?? "");
	// Keep undated rows ahead of even the latest valid date.
	return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

/**
 * Everything waiting for this person now: decisions, questions and approvals,
 * wherever they were asked (the full approval inbox, chats and team rules).
 * `total` is the one "Needs you" number; every screen shows this one. Proposed
 * work holds nobody up, so it has its own count and is not part of it.
 *
 * `badge` is for the numbers on every page. It leaves out proposed work and
 * project names, and reads the chats once: that read asks each of the person's
 * workspaces, so only the screens that list the requests keep it fresh.
 */
export function useNeedsYouList(
	search: WorkHomeSearch = {},
	{ badge = false }: { badge?: boolean } = {},
) {
	const {
		apps,
		pending,
		failed,
		error: appsError,
		truncated,
		retry: retryApps,
	} = useWorkApps();
	const installed = apps.find((app) => app.role === "deck");
	const config = DecisionDeckConfigSchema.safeParse(
		installed
			? installed.manifest.config
			: !pending && !failed && !truncated
				? defaultWorkApps.deck.config
				: undefined,
	);
	const queue = useDeckCount(config.success ? config.data : undefined);
	const authority = useOsOperationalContext().data?.authority;
	const role = authority?.role;
	const administers = role === "owner" || role === "admin";
	const mayDecideProposed = administers && !badge;
	const title = workTitleFilter(search.q)?.toLowerCase();
	const inGroupOrProject = Boolean(search.group || search.project);
	const scoped = Boolean(inGroupOrProject || title);
	const groupScope = {
		...workGroupScopeFilters(search.group),
		...(search.project ? { projectId: search.project } : {}),
	};
	const handIns = useQuery(
		workItemsAwaitingMyApprovalQueryOptions({
			...groupScope,
			...(title ? { titleContains: title } : {}),
		}),
	);
	const handInRows = handIns.data?.data;
	// Chats and rules belong to no project or work group.
	const chatApprovals = useOmitRefused()(
		useQuery({
			...workspaceChatApprovalsQueryOptions(),
			enabled: (query) => !scoped && (!badge || query.state.data === undefined),
		}),
	);
	const ruleApprovals = useInfiniteQuery({
		...pendingRuleApprovalsQueryOptions(),
		enabled: administers && !scoped,
	});
	const chats = scoped ? undefined : chatApprovals.data?.chats;
	const rulePages =
		administers && !scoped ? ruleApprovals.data?.pages : undefined;
	const rules = useMemo(
		() => rulePages?.flatMap((page) => page.rules) ?? [],
		[rulePages],
	);
	/** The Work in the chosen group and project. */
	const scope = useQuery({
		...workMapQueryOptions(12, groupScope),
		enabled: inGroupOrProject,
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
	for (const row of badge ? [] : queue.requests) {
		const id = row.workItem?.projectId ?? row.request.projectId;
		if (id) projectIds.add(id);
	}
	for (const row of badge ? [] : queue.work) {
		if (row.workItem.projectId) projectIds.add(row.workItem.projectId);
	}
	if (mayDecideProposed) {
		for (const row of proposedRows ?? []) {
			if (row.projectId) projectIds.add(row.projectId);
		}
	}
	const projectNameEntries = useQueries({
		queries: Array.from(projectIds, projectNameQueryOptions),
		combine: (results) =>
			results.flatMap(({ data }) =>
				data?.name ? [[data.id, data.name] as const] : [],
			),
	});
	const rows = useMemo(() => {
		const list: NeedsYouRow[] = [];
		const projectNames = new Map(projectNameEntries);
		const members = new Set(scope.data?.items.map((item) => item.id));
		for (const row of queue.requests) {
			const blockers = inGroupOrProject
				? row.blockedWorkItems?.filter((item) => members.has(item.id))
				: row.blockedWorkItems;
			const subject = interactionSubject(row.request);
			const projectId = row.workItem?.projectId ?? row.request.projectId;
			if (search.project && projectId !== search.project && !blockers?.length)
				continue;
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
			const project = projectId ? projectNames.get(projectId) : undefined;
			const reviewable =
				!badge &&
				row.canRespond &&
				row.request.requestedFromType === "user" &&
				!row.responseCount &&
				!row.blockedWorkItems?.length &&
				!row.latestDraft &&
				!row.outbound &&
				isBulkReviewableDecision(row.request);
			list.push({
				key: `request:${row.request.id}`,
				// An approval-kind request opens in the Decisions deck, not on the
				// Approvals tab (runtime approvals, Work-start proposals), so it is
				// counted where it can be found.
				type: kind === "question" ? "questions" : "decisions",
				title: subject,
				handoff:
					row.request.kind === "handoff" &&
					row.request.metadata?.schema !== "tedix.work-proposal.v1",
				dueAt: row.request.dueAt,
				expiresAt: row.request.expiresAt,
				urgency: reviewable
					? "later"
					: decisionCaptureSummary(row.request.metadata)?.urgency,
				reviewTarget: reviewable
					? {
							requestId: row.request.id,
							expectedRequestVersion: row.request.version,
						}
					: undefined,
				// The project says what it is about; who asked only when there is none.
				detail: row.cover?.covering
					? germanCopy(
							`Covering for ${row.cover.awayName}`,
							`Vertretung für ${row.cover.awayName}`,
						)
					: (project ?? (row.askedBy ? plainAskerName(row.askedBy) : null)),
				at: row.request.requestedAt,
				href: `/work/interactions/${row.request.id}`,
				blockedWorkItems: blockers?.length ? blockers : undefined,
			});
		}
		for (const row of queue.work) {
			if (search.group && !members.has(row.workItem.id)) continue;
			if (search.project && row.workItem.projectId !== search.project) continue;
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
		for (const item of handInRows ?? []) {
			list.push({
				key: `hand-in:${item.id}`,
				type: "approvals",
				handIn: true,
				title: item.title,
				detail: "Result awaiting your approval",
				at: item.handedInAt,
				dueAt: item.reviewDueAt,
				href: `/work/items/${item.id}`,
			});
		}
		for (const row of queue.pendingRuntimeApprovals ?? []) {
			if (
				!hasOsApprovalAuthority(authority) ||
				!isActionableRuntimeApproval(row)
			)
				continue;
			if (
				inGroupOrProject ||
				(title && !row.description.toLowerCase().includes(title))
			)
				continue;
			list.push({
				key: `approval:${row.id}`,
				type: "approvals",
				title: plainApprovalTitle(
					row.description || row.review.summary,
					row.payload,
				),
				urgency: isUrgentRuntimeApproval({
					review: row.review,
					payload: row.payload ?? {},
				})
					? "now"
					: null,
				expiresAt: row.expiresAt,
				detail: null,
				at: row.createdAt,
				href: workHref({
					tab: "needs-you",
					type: "approvals",
					approval: row.id,
				}),
			});
		}
		for (const chat of chats ?? [])
			list.push({
				key: `chat-approval:${chat.workspaceId}:${chat.conversationId}`,
				type: "approvals",
				title: sanitizeUntrustedText(chat.title),
				detail: [
					sanitizeUntrustedText(
						chat.conversationTitle ||
							germanCopy("Untitled chat", "Chat ohne Titel"),
					),
					sanitizeUntrustedText(chat.workspaceName),
					...(chat.count > 1 ? [`${chat.count} changes waiting`] : []),
				].join(" · "),
				at: chat.at,
				href: `/workspace/${chat.workspaceId}?${new URLSearchParams({
					pane: "chat",
					conversation: chat.conversationId,
					chatApproval: chat.approvalId,
				})}`,
			});
		for (const rule of rules)
			list.push({
				key: `rule:${rule.id}`,
				type: "approvals",
				title: `Rule waiting: ${sanitizeUntrustedText(rule.text)}`,
				detail: rule.authorName
					? `Written by ${sanitizeUntrustedText(rule.authorName)}`
					: null,
				at: null,
				href: "/inbox",
			});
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
					proposalSummary: workProposalSummary(item, true),
					skillRunId:
						typeof item.metadata?.skillRunId === "string"
							? item.metadata.skillRunId
							: undefined,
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
		badge,
		queue.work,
		queue.pendingRuntimeApprovals,
		authority,
		queue.factoryCount,
		handInRows,
		chats,
		rules,
		proposedRows,
		scope.data,
		search.group,
		search.project,
		inGroupOrProject,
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
		approvals: handIns.data?.pagination.total ?? 0,
		questions: 0,
		proposed: proposedTotal,
	};
	for (const row of rows)
		if (row.type !== "proposed" && !row.handIn)
			counts[row.type] += row.key === "factory-cards" ? queue.factoryCount : 1;
	const total = counts.decisions + counts.approvals + counts.questions;
	return {
		rows,
		handInRows,
		rules,
		ruleApprovals,
		counts,
		/** Proposed work in the count that has no row, such as a project's queue. */
		unlistedProposed: Math.max(
			0,
			proposedTotal - rows.filter((row) => row.type === "proposed").length,
		),
		total,
		scoped,
		more:
			queue.more ||
			(inGroupOrProject && scope.data?.truncated === true) ||
			(!scoped &&
				(chatApprovals.data?.partial === true ||
					(administers && ruleApprovals.hasNextPage))),
		/** Not every matching proposal is in the count. */
		moreProposed:
			scoped &&
			mayDecideProposed &&
			scopedProposed.data?.pagination.hasMore === true,
		/** Some workspaces could not say whether a chat waits. */
		chatsPartial: !scoped && chatApprovals.data?.partial === true,
		ready:
			config.success &&
			!queue.queuePending &&
			!handIns.isLoading &&
			(!inGroupOrProject || !scope.isPending) &&
			(!mayDecideProposed || !proposalsQuery.isPending),
		/** A first read is still running, so the count is not known yet. */
		loading:
			pending ||
			handIns.isLoading ||
			(config.success && !queue.queueFailed && Boolean(queue.queuePending)) ||
			(inGroupOrProject && scope.isLoading) ||
			(mayDecideProposed && proposalsQuery.isLoading),
		error:
			queue.queueError ??
			handIns.error ??
			(scoped
				? null
				: (chatApprovals.error ??
					(administers ? ruleApprovals.error : null))) ??
			(inGroupOrProject ? scope.error : null) ??
			(mayDecideProposed ? proposalsQuery.error : null) ??
			(!config.success ? appsError : null),
		failed:
			(!pending && !config.success) ||
			queue.queueFailed ||
			handIns.isError ||
			(inGroupOrProject && scope.isError) ||
			(mayDecideProposed && proposalsQuery.isError),
		/** Results from scheduled work, chats and rules load after the queue. */
		settling:
			!scoped &&
			(Boolean(queue.pending) ||
				chatApprovals.isLoading ||
				ruleApprovals.isLoading),
		partial:
			!scoped &&
			(Boolean(queue.failed) ||
				chatApprovals.isError ||
				(administers && ruleApprovals.isError)),
		retry: () => {
			if (!config.success) retryApps();
			return Promise.all([
				config.success ? queue.refetch() : undefined,
				handIns.refetch(),
				scoped ? undefined : chatApprovals.refetch(),
				administers && !scoped ? ruleApprovals.refetch() : undefined,
				inGroupOrProject ? scope.refetch() : undefined,
				mayDecideProposed ? proposalsQuery.refetch() : undefined,
			]);
		},
	};
}
