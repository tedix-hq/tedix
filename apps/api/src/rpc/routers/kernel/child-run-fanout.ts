import type {
	HomeChildRunTree,
	HomeChildRunTreeNode,
} from "@tedix/api-contract/schemas/kernel-child-runs";
import {
	listTediRuntimeEvents,
	type TediRuntimeEventRow,
} from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { type FanoutSlotRecord, readFanoutSlots } from "@tedix/provisioning";
import type { BaseContext } from "../../orpc";
import { requireOrgId } from "../../org-scope";
import { getProvisioningConfig } from "../tedis/helpers";
import { summarizeChildRuntimeEvents } from "./child-run-events";
import { childRunStatusFromSummary } from "./runtime-shared";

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
