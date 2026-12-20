import type {
	HomeChildRunStatus,
	HomeChildRunTree,
	HomeChildRunTreeNode,
} from "@tedix/api-contract/schemas/kernel-child-runs";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { latestIso, nonNullRecord, stringFromPayload } from "./runtime-shared";

export {
	augmentTreeWithFanoutChildren,
	buildFanoutChildNodes,
} from "./child-run-fanout";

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
