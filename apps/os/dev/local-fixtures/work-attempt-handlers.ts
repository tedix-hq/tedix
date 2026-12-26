/**
 * Local fixture handlers: Work Item attempts, run logs and repository candidates.
 */

import { fid, RpcError, T4, T5 } from "./core";
import { WORK_ATTEMPTS, WORK_ITEMS, workItemId, workItemSummary } from "./work";
import {
	minutesAgo,
	localRunMessages,
	LOCAL_RUN_USER,
	localRunAttempts,
	localLiveRun,
	localRunSteps,
} from "./work-run-fixtures";

export const attemptHandlers: Record<string, (input: never) => unknown> = {
	"workItems/listAttempts": (input: { id: string }) => ({
		data: localRunAttempts(input.id),
		nextCursor: null,
	}),
	"workItems/listAttemptSteps": (input: { id: string; afterSeq?: number }) => {
		const attempt = localRunAttempts(input.id)[0];
		const waiting = {
			id: fid("48", 1),
			attemptId: fid("47", 1),
			kind: "follow_up" as const,
			body: "Also keep the old export column, the finance sheet still reads it.",
			senderType: "user" as const,
			senderId: LOCAL_RUN_USER,
			interrupt: false,
			createdAt: new Date(minutesAgo(1)).toISOString(),
			deliveredAt: new Date(minutesAgo(0.9)).toISOString(),
			appliedAt: null,
		};
		return {
			attemptId: attempt?.id ?? null,
			live: Boolean(localLiveRun(input.id)),
			steps: localRunSteps(input.id).filter(
				(step) => input.afterSeq === undefined || step.seq > input.afterSeq,
			),
			messages: [waiting, ...localRunMessages]
				.filter((message) => message.attemptId === attempt?.id)
				.map(({ attemptId: _attemptId, ...message }) => message),
		};
	},
	"workItems/initializeRepositoryCandidate": () => {
		throw new RpcError(
			"FORBIDDEN",
			"Only the current verified executor can initialize this candidate",
		);
	},
	"workItems/readRepositoryCandidate": () => {
		throw new RpcError(
			"CONFLICT",
			"Current executor has not initialized a shared repository candidate",
		);
	},
	"workItems/submitRepositoryCandidate": () => {
		throw new RpcError(
			"FORBIDDEN",
			"Only the current verified executor can submit this candidate",
		);
	},
	"workItems/sealRepositoryCandidate": () => {
		throw new RpcError(
			"FORBIDDEN",
			"Only the current verified executor can seal this candidate",
		);
	},
	"workItems/applyRepositoryCandidate": () => {
		throw new RpcError(
			"FORBIDDEN",
			"Repository publication requires the current verified native executor",
		);
	},
	"workItems/reconcileRepositoryCandidate": () => {
		throw new RpcError(
			"FORBIDDEN",
			"Repository publication observation requires a verified native executor",
		);
	},
	"workItems/readAttemptRepository": (input: {
		operation: "log" | "tree" | "file";
		path?: string;
	}) => {
		const repository = {
			version: 1 as const,
			provider: "cloudflare_artifacts" as const,
			status: "ready" as const,
			mode: "create" as const,
			repositoryName: `work-${workItemId(1).slice(0, 8)}-${fid("47", 1)}`,
			repositoryId: "repo-local-1",
			remote: "https://artifacts.example/local/work.git",
			defaultBranch: "main",
			sourceRepositoryName: null,
			sourceRef: null,
			baseRevision: "b".repeat(40),
			workItemId: workItemId(1),
			workItemVersion: 1,
			admissionSpecRevision: "rev-local-1",
			admissionId: fid("47", 0x41),
			attemptId: fid("47", 1),
			observedAt: T5,
			reason: null,
		};
		const base = { repository, resolvedRevision: "c".repeat(40) };
		if (input.operation === "log")
			return {
				...base,
				operation: "log" as const,
				commits: [
					{
						hash: "c".repeat(40),
						treeHash: "d".repeat(40),
						message: "Cohort export wired to Work evidence",
						author: { name: "Miles", email: "miles@tedix.local" },
						parents: ["b".repeat(40)],
						committedAt: T5,
					},
					{
						hash: "b".repeat(40),
						treeHash: "e".repeat(40),
						message: "Start cohort view",
						author: { name: "Miles", email: "miles@tedix.local" },
						parents: [],
						committedAt: T4,
					},
				],
			};
		if (input.operation === "tree")
			return {
				...base,
				operation: "tree" as const,
				path: input.path ?? "",
				exists: true,
				entries: input.path
					? [
							{
								name: "index.ts",
								path: `${input.path}/index.ts`,
								mode: "100644",
								hash: "f".repeat(40),
								type: "blob" as const,
							},
						]
					: [
							{
								name: "src",
								path: "src",
								mode: "40000",
								hash: "e".repeat(40),
								type: "tree" as const,
							},
							{
								name: "README.md",
								path: "README.md",
								mode: "100644",
								hash: "f".repeat(40),
								type: "blob" as const,
							},
						],
				truncated: false,
			};
		const body = "# Cohort\n\nLocal fixture repository file.\n";
		return {
			...base,
			operation: "file" as const,
			path: input.path ?? "README.md",
			exists: true,
			size: body.length,
			mediaType: "text/plain",
			binary: false,
			dataBase64: btoa(body),
			truncated: false,
		};
	},
	"workItems/reviewAttemptRepository": (input: {
		id: string;
		attemptId: string;
		expectedHeadRevision: string;
		operation: string;
		path?: string;
	}) => ({
		workItemId: input.id,
		attemptId: input.attemptId,
		baseRevision: "a".repeat(40),
		headRevision: input.expectedHeadRevision,
		repository: {
			name: "work-example",
			mode: "create",
			defaultBranch: "main",
			sourceRepositoryName: null,
			sourceRef: null,
		},
		lifecycle: {
			version: 1,
			headRevision: input.expectedHeadRevision,
			review: {
				status: "not_reviewed",
				evidenceRef: null,
				reviewedAt: null,
			},
			merge: {
				status: "not_merged",
				canonicalLedger: null,
				repository: null,
				commitSha: null,
				mergedAt: null,
			},
			deployment: {
				status: "not_deployed",
				surface: null,
				revision: null,
				evidenceRef: null,
				observedAt: null,
			},
		},
		currentHeadRevision: input.expectedHeadRevision,
		operation: input.operation,
		path: input.path ?? "",
		entries:
			input.operation === "tree"
				? [
						{
							name: "README.md",
							type: "blob",
							hash: "c".repeat(40),
							change: "modified",
						},
					]
				: [],
		commits:
			input.operation === "history"
				? [
						{
							hash: input.expectedHeadRevision,
							message: "Update example",
							authoredAt: 1_790_000_000,
						},
					]
				: [],
		nextOffset: null,
		truncated: false,
		base:
			input.operation === "compare"
				? { status: "text", text: "Example before\n", bytes: 15 }
				: null,
		head:
			input.operation === "compare"
				? { status: "text", text: "Example after\n", bytes: 14 }
				: null,
	}),
	"workItems/listEvidence": () => ({ data: [], nextCursor: null }),
	"workItems/listEvents": () => ({ events: [], nextSequence: null }),
	"workItems/getAgentScorecard": () => ({
		history: {
			observedAt: new Date().toISOString(),
			windows: ([7, 30] as const).map((days) => ({
				days,
				since: new Date(Date.now() - days * 86400000).toISOString(),
				rows: ["codex", "tedi"].map((executor) => ({
					executor,
					model: "example-model",
					attempts: days === 7 ? 3 : 8,
					items: 2,
					succeeded: 1,
					landedUnverified: 1,
					failed: 1,
					cancelled: 0,
					expired: 0,
					rejected: 0,
					unsettled: days === 7 ? 0 : 5,
					successRate: 1 / 3,
					medianSettleMs: 60000,
					p90SettleMs: 180000,
					attemptsPerItem: days === 7 ? 1.5 : 4,
					landedItems: 1,
					costPerLandedItemUsd: 0.12,
					tokensPerLandedItem: 4200,
					reverts: null,
					redCi: null,
					qualityObservedCommits: 0,
					landedCommits: 1,
				})),
			})),
		},
		tedis: [
			{
				id: "fixture-tedi",
				runner: "Juniper",
				started: 3,
				done: 2,
				failed: 1,
				durationMs: 125000,
				costUsd: 0.12,
				tokens: 4200,
			},
		],
		localMetrics: [],
	}),
	"workItems/listAttemptProjection": (
		input:
			| {
					projectId?: string;
					workItemId?: string;
					live?: boolean;
					runtimeStates?: string[];
					outcomes?: string[];
					executorType?: string;
					limit?: number;
			  }
			| undefined,
	) => {
		const rows = WORK_ATTEMPTS.filter((attempt) => {
			const item = WORK_ITEMS.find((row) => row.id === attempt.workItemId);
			return (
				item !== undefined &&
				(input?.projectId === undefined ||
					item.projectId === input.projectId) &&
				(input?.workItemId === undefined ||
					attempt.workItemId === input.workItemId) &&
				(!input?.live ||
					(attempt.outcome === null &&
						attempt.expiresAt !== null &&
						Date.parse(attempt.expiresAt) > Date.now())) &&
				(input?.runtimeStates === undefined ||
					input.runtimeStates.includes(attempt.runtimeState)) &&
				(input?.outcomes === undefined ||
					(attempt.outcome !== null &&
						input.outcomes.includes(attempt.outcome))) &&
				(input?.executorType === undefined ||
					attempt.executorType === input.executorType)
			);
		});
		const limit = input?.limit ?? 50;
		return {
			data: rows.slice(0, limit).map((attempt) => ({
				attempt,
				workItem: workItemSummary(
					WORK_ITEMS.find((row) => row.id === attempt.workItemId)!,
				),
				laneState: null,
				...(input?.live
					? {
							lastStep: {
								at: Date.parse(attempt.heartbeatAt),
								kind: "message",
								text: "Checking the delivery list against the orders.",
							},
						}
					: {}),
			})),
			nextCursor: null,
			hasMore: rows.length > limit,
		};
	},
};
