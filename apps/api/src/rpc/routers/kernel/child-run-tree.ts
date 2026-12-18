import { requireOrgId } from "../../org-scope";
import type {
	HomeChildRunStatus,
	HomeChildRunTree,
	HomeChildRunTreeNode,
} from "@tedix/api-contract/schemas/kernel-child-runs";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import {
	listTediRuntimeEvents,
	type TediRuntimeEventRow,
} from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { type FanoutSlotRecord, readFanoutSlots } from "@tedix/provisioning";
import type { BaseContext } from "../../orpc";
import { getProvisioningConfig } from "../tedis/helpers";
import { summarizeChildRuntimeEvents } from "./child-run-events";
import {
	childRunStatusFromSummary,
	latestIso,
	nonNullRecord,
	stringFromPayload,
} from "./runtime-shared";

const TERMINAL_TREE_STATUSES = new Set<HomeChildRunStatus>([
	"partial",
	"completed",
	"failed",
	"canceled",
]);

function isTerminalTreeStatus(status: unknown): status is HomeChildRunStatus {
	return TERMINAL_TREE_STATUSES.has(status as HomeChildRunStatus);
}

function homeChildRunTreeStatus(run: HomeRun): HomeChildRunStatus {
	const metadataStatus = nonNullRecord(run.metadata)?.childRunStatus;
	// A settled Home row owns the outcome. Its last child observation can be
	// older than the settlement: a dispatch that never published events keeps
	// `childRunStatus: "queued"` after `run.failed` exists (live rows 6d2934f1,
	// 63387b00 on 2026-11-01 stayed "queued" in the tree for days), so a
	// non-terminal child status never outranks a terminal parent.
	const parentTerminal =
		run.status === "completed" ||
		run.status === "failed" ||
		run.status === "canceled";
	if (parentTerminal && !isTerminalTreeStatus(metadataStatus))
		return run.status as HomeChildRunStatus;
	if (
		metadataStatus === "queued" ||
		metadataStatus === "running" ||
		metadataStatus === "streaming" ||
		metadataStatus === "requires_approval" ||
		metadataStatus === "partial" ||
		metadataStatus === "completed" ||
		metadataStatus === "failed" ||
		metadataStatus === "canceled"
	) {
		return metadataStatus;
	}
	if (
		run.status === "queued" ||
		run.status === "running" ||
		run.status === "requires_approval" ||
		run.status === "completed" ||
		run.status === "failed" ||
		run.status === "canceled"
	) {
		return run.status;
	}
	return "queued";
}

function homeChildRunTreeLabel(run: HomeRun): string {
	const metadata = nonNullRecord(run.metadata) ?? {};
	const route = nonNullRecord(metadata.kernelRoute);
	const owner = stringFromPayload(route?.ownerLabel);
	return (
		owner ??
		stringFromPayload(metadata.delegatedTediSlug) ??
		run.delegatedTediId ??
		run.childRunId ??
		run.id
	);
}

/** Read live fan-out slots from the tedi-runtime DO for a delegation node. Fail-soft → []. */
async function readFanoutSlotsForNode(
	context: BaseContext,
	node: {
		delegatedTediId: string;
		childRunId: string;
		metadata?: Record<string, unknown> | null;
	},
): Promise<FanoutSlotRecord[]> {
	try {
		const slug =
			typeof node.metadata?.delegatedTediSlug === "string"
				? node.metadata.delegatedTediSlug
				: null;
		if (!slug) return [];
		const config = getProvisioningConfig({ slug }, context.env);
		// Skip when no service-binding fetcher (test env or misconfigured API).
		if (!config?.fetcher) return [];
		const result = await readFanoutSlots(config, {
			parentRunId: node.childRunId,
			limit: 20,
		});
		return result.slots ?? [];
	} catch {
		return [];
	}
}

/**
 * Query tediRuntimeEvents for terminal fan-out child runs belonging to a
 * given tedi. Fan-out runIds follow the pattern `${tediId}:fanout:%`. Groups
 * by runId to derive per-child status. Fail-soft → empty map.
 */
async function readTerminalFanoutRuns(
	context: BaseContext,
	tediId: string,
): Promise<Map<string, "partial" | "completed" | "failed" | "canceled">> {
	try {
		const rows = await listTediRuntimeEvents(context.db, {
			organizationId: requireOrgId(context),
			tediId,
			runIdPrefix: `${tediId}:fanout:`,
			order: "desc",
			limit: 200,
		});
		const byRunId = new Map<string, TediRuntimeEventRow[]>();
		for (const row of rows) {
			if (!row.runId) continue;
			const existing = byRunId.get(row.runId) ?? [];
			existing.push(row);
			byRunId.set(row.runId, existing);
		}
		const result = new Map<
			string,
			"partial" | "completed" | "failed" | "canceled"
		>();
		for (const [runId, runRows] of byRunId) {
			const summary = summarizeChildRuntimeEvents(runRows);
			const childStatus = childRunStatusFromSummary(summary);
			if (
				childStatus === "partial" ||
				childStatus === "completed" ||
				childStatus === "failed" ||
				childStatus === "canceled"
			) {
				result.set(runId, childStatus);
			}
		}
		return result;
	} catch {
		return new Map();
	}
}

/**
 * Build `HomeChildRunTreeNode` children for a delegation node by merging live
 * fan-out slots (from the DO) with terminal statuses (from tediRuntimeEvents).
 */
export function buildFanoutChildNodes(input: {
	homeRunId: string;
	conversationId: string;
	delegatedTediId: string;
	liveSlots: FanoutSlotRecord[];
	terminalByRunId: Map<string, "partial" | "completed" | "failed" | "canceled">;
}): HomeChildRunTreeNode[] {
	const seen = new Set<string>();
	const children: HomeChildRunTreeNode[] = [];

	for (const slot of input.liveSlots) {
		if (!slot.childRunId || seen.has(slot.childRunId)) continue;
		seen.add(slot.childRunId);
		// If D1 says terminal, trust that over the slot's "queued" status.
		const terminalStatus = input.terminalByRunId.get(slot.childRunId);
		const status: HomeChildRunTreeNode["status"] = terminalStatus ?? "queued";
		const active =
			status !== "partial" &&
			status !== "completed" &&
			status !== "failed" &&
			status !== "canceled";
		children.push({
			id: `fanout:${input.delegatedTediId}:${slot.childRunId}`,
			homeRunId: input.homeRunId,
			conversationId: input.conversationId,
			delegatedTediId: input.delegatedTediId,
			childRunId: slot.childRunId,
			parentRunId: null,
			label: slot.ownerLabel || slot.objective || slot.childRunId,
			status,
			active,
			depth: 1,
			updatedAt: slot.dispatchedAt,
			children: [],
			metadata: { source: "fanout" },
		});
	}

	// Add terminal children not in the live-slot list.
	for (const [runId, terminalStatus] of input.terminalByRunId) {
		if (seen.has(runId)) continue;
		seen.add(runId);
		children.push({
			id: `fanout:${input.delegatedTediId}:${runId}`,
			homeRunId: input.homeRunId,
			conversationId: input.conversationId,
			delegatedTediId: input.delegatedTediId,
			childRunId: runId,
			parentRunId: null,
			label: `Fan-out ${runId.split(":fanout:").at(-1) ?? runId}`,
			status: terminalStatus,
			active: false,
			depth: 1,
			updatedAt: null,
			children: [],
			metadata: { source: "fanout" },
		});
	}

	return children;
}

/**
 * Augment a `HomeChildRunTree` with within-tedi fan-out children for each
 * delegation node. Reads live slots from the tedi-runtime DO and terminal
 * statuses from `tediRuntimeEvents`. Fail-soft: any per-node failure returns
 * the node with `children: []` (today's behavior) — never throws.
 */
export async function augmentTreeWithFanoutChildren(
	context: BaseContext,
	tree: HomeChildRunTree,
	rows: KernelRuntimeRun[],
): Promise<HomeChildRunTree> {
	// Only process delegation nodes that are not already terminal on the kernel side.
	const activeDelegationNodes = tree.nodes.filter(
		(node) =>
			node.delegatedTediId &&
			node.childRunId &&
			(node.status === "queued" ||
				node.status === "running" ||
				node.status === "streaming" ||
				node.status === "requires_approval"),
	);
	if (activeDelegationNodes.length === 0) return tree;

	// Cap parallel DO calls to 5 to avoid overloading in wide conversations.
	const cappedNodes = activeDelegationNodes.slice(0, 5);

	// Build a slug lookup from the raw rows (metadata.delegatedTediSlug).
	const slugByChildRunId = new Map<string, string>();
	for (const row of rows) {
		if (!row.childRunId) continue;
		const slug =
			typeof (row.metadata as Record<string, unknown> | null)
				?.delegatedTediSlug === "string"
				? (row.metadata as Record<string, unknown>).delegatedTediSlug
				: null;
		if (typeof slug === "string") slugByChildRunId.set(row.childRunId, slug);
	}

	// Parallel: fetch live slots + terminal events for each active delegation node.
	const augmented = await Promise.all(
		cappedNodes.map(async (node) => {
			if (!node.delegatedTediId || !node.childRunId) {
				return { nodeId: node.id, children: [] as HomeChildRunTreeNode[] };
			}
			try {
				const slug = slugByChildRunId.get(node.childRunId) ?? null;
				const [liveSlots, terminalByRunId] = await Promise.all([
					readFanoutSlotsForNode(context, {
						delegatedTediId: node.delegatedTediId,
						childRunId: node.childRunId,
						metadata: slug ? { delegatedTediSlug: slug } : null,
					}),
					readTerminalFanoutRuns(context, node.delegatedTediId),
				]);
				const children = buildFanoutChildNodes({
					homeRunId: node.homeRunId,
					conversationId: node.conversationId,
					delegatedTediId: node.delegatedTediId,
					liveSlots,
					terminalByRunId,
				});
				return { nodeId: node.id, children };
			} catch {
				return { nodeId: node.id, children: [] as HomeChildRunTreeNode[] };
			}
		}),
	);

	if (augmented.every(({ children }) => children.length === 0)) return tree;

	const childrenByNodeId = new Map<string, HomeChildRunTreeNode[]>();
	for (const { nodeId, children } of augmented) {
		if (children.length > 0) childrenByNodeId.set(nodeId, children);
	}

	const augmentedNodes = tree.nodes.map((node) => {
		const fanoutChildren = childrenByNodeId.get(node.id);
		if (!fanoutChildren || fanoutChildren.length === 0) return node;
		return { ...node, children: fanoutChildren };
	});

	return { ...tree, nodes: augmentedNodes };
}

export function buildHomeChildRunTree(input: {
	organizationId: string;
	conversationId: string;
	runs: HomeRun[];
}): HomeChildRunTree {
	const nodes: HomeChildRunTreeNode[] = input.runs.flatMap(
		(run): HomeChildRunTreeNode[] => {
			const metadata = nonNullRecord(run.metadata);
			const plan = nonNullRecord(metadata?.homePlan);
			const assignments = Array.isArray(plan?.assignments)
				? plan.assignments.flatMap((value): HomeChildRunTreeNode[] => {
						const assignment = nonNullRecord(value);
						const delegatedTediId = stringFromPayload(assignment?.ownerTediId);
						const childRunId = stringFromPayload(assignment?.childRunId);
						if (!delegatedTediId && !childRunId) return [];
						const rawStatus = stringFromPayload(assignment?.status);
						const liveStatus: HomeChildRunStatus =
							rawStatus === "completed" ||
							rawStatus === "failed" ||
							rawStatus === "canceled" ||
							rawStatus === "queued" ||
							rawStatus === "running" ||
							rawStatus === "streaming"
								? rawStatus
								: "requires_approval";
						// Once the plan run itself has settled, no branch is still waiting:
						// a dispatched branch inherits the parent outcome and a branch that
						// never got a child run was dropped with the plan.
						const planTerminal =
							run.status === "completed" ||
							run.status === "failed" ||
							run.status === "canceled";
						const status: HomeChildRunStatus =
							planTerminal && !isTerminalTreeStatus(liveStatus)
								? childRunId
									? (run.status as HomeChildRunStatus)
									: "canceled"
								: liveStatus;
						const active =
							status === "queued" ||
							status === "running" ||
							status === "streaming" ||
							status === "requires_approval";
						return [
							{
								id: childRunId
									? `child:${delegatedTediId ?? "unknown"}:${childRunId}`
									: `assignment:${run.id}:${stringFromPayload(assignment?.id) ?? delegatedTediId ?? "unknown"}`,
								homeRunId: run.id,
								conversationId: run.conversationId,
								delegatedTediId: delegatedTediId ?? null,
								childRunId: childRunId ?? null,
								parentRunId: run.id,
								label:
									stringFromPayload(assignment?.ownerLabel) ??
									stringFromPayload(assignment?.ownerSlug) ??
									"Tedi",
								status,
								active,
								depth: 1,
								updatedAt: run.updatedAt ?? null,
								children: [],
								metadata: {
									objective: stringFromPayload(assignment?.objective) ?? null,
									preview: stringFromPayload(assignment?.error) ?? null,
									workItemId: stringFromPayload(assignment?.workItemId) ?? null,
								},
							},
						];
					})
				: [];
			if (assignments.length > 0) {
				const status = homeChildRunTreeStatus(run);
				return [
					{
						id: `home:${run.id}`,
						homeRunId: run.id,
						conversationId: run.conversationId,
						delegatedTediId: null,
						childRunId: null,
						parentRunId: null,
						label: "Home plan",
						status,
						active: assignments.some((assignment) => assignment.active),
						depth: 0,
						updatedAt: run.updatedAt ?? null,
						children: assignments,
						metadata: { progress: run.progress },
					},
				];
			}
			if (!run.delegatedTediId && !run.childRunId) return [];
			const status = homeChildRunTreeStatus(run);
			const active =
				status === "queued" ||
				status === "running" ||
				status === "streaming" ||
				status === "requires_approval";
			const childRunId = run.childRunId ?? null;
			const id = childRunId
				? `child:${run.delegatedTediId ?? "unknown"}:${childRunId}`
				: `home:${run.id}`;
			return [
				{
					id,
					homeRunId: run.id,
					conversationId: run.conversationId,
					delegatedTediId: run.delegatedTediId ?? null,
					childRunId,
					parentRunId: null,
					label: homeChildRunTreeLabel(run),
					status,
					active,
					// Home delegations are single-level today; recursive schema stays for future nested delegation.
					depth: 0,
					updatedAt: run.updatedAt ?? null,
					children: [],
					metadata: {
						progress: run.progress,
						preview: nonNullRecord(run.metadata)?.childRunPreview ?? null,
						workItemId:
							stringFromPayload(nonNullRecord(run.metadata)?.workItemId) ??
							null,
					},
				},
			];
		},
	);
	const activeNodeId = nodes.find((node) => node.active)?.id ?? null;
	return {
		organizationId: input.organizationId,
		conversationId: input.conversationId,
		nodes,
		activeNodeId,
		updatedAt: latestIso(nodes.map((node) => node.updatedAt)),
	};
}
