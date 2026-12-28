/**
 * Local fixture handlers: linked machines, dispatcher health, runner policy and budgets.
 */

import type { ListedMachineToolCall } from "@tedix/api-contract/schemas/machine-tool-calls";
import type {
	Machine,
	MachineDevice,
} from "@tedix/api-contract/schemas/machines";
import type {
	OrganizationRunnerPolicy,
	RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import { LOCAL_OUTBOUND } from "../outbound-fixture";
import { fid, ORG_ID, RpcError, T0, T4, TEDI_NOVA } from "./core";
import { TEDIS } from "./tedis";
import { WORK_ITEMS, workItemId } from "./work";
import { minutesAgo } from "./work-run-fixtures";

/** Two Macs that share a name stay two linked devices. */
const LOCAL_LINKED_MACS: MachineDevice[] = [
	{
		deviceId: "00000000-0000-4000-8000-0000000000d1",
		name: "studio-mac",
		linkedBy: { userId: "user-demo", name: "Demo Owner" },
		linkedAt: "2026-12-01T09:00:00.000Z",
		lastSeenAt: new Date(Date.now() - 60_000).toISOString(),
		canRevoke: true,
	},
	{
		deviceId: "00000000-0000-4000-8000-0000000000d2",
		name: "studio-mac (2)",
		linkedBy: { userId: "user-demo-2", name: "Second Member" },
		linkedAt: "2026-12-10T15:30:00.000Z",
		lastSeenAt: null,
		canRevoke: true,
	},
];

const SAMPLE_RUNNER_POLICY: OrganizationRunnerPolicy = {
	runners: ["any-local", "codex", "claude-code", "opencode", "tedi", "t3"],
	routing: {
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		tools: {
			t3: {
				strengths:
					"Default for most coding across Codex, Claude, OpenCode, Antigravity and Devin.",
				menu: [
					{
						difficulty: "mechanical",
						model: "codex/gpt-6.1-terra",
						options: { reasoningEffort: "medium" },
						context: "ChatGPT Pro plan (weekly allowance)",
						frontier: false,
					},
					{
						difficulty: "general",
						model: "codex/gpt-6.2-sol",
						options: { reasoningEffort: "medium" },
						context: "ChatGPT Pro plan (weekly allowance)",
						frontier: true,
					},
					{
						difficulty: "hard",
						model: "claudeAgent/claude-opus-5-5",
						options: { effort: "high" },
						context: "Claude plan (weekly allowance)",
						frontier: true,
					},
				],
			},
		},
		rules: [
			{
				name: "hard",
				tags: ["security", "architecture"],
				sizes: ["large"],
				risks: ["high", "critical"],
				routes: [
					{
						executor: "t3",
						model: "claudeAgent/claude-opus-5-5",
						tier: "hard",
						options: { effort: "high" },
					},
				],
			},
			{
				name: "mechanical",
				tags: ["mechanical", "docs"],
				sizes: ["small"],
				risks: [],
				routes: [
					{
						executor: "t3",
						model: "codex/gpt-6.1-terra",
						tier: "mechanical",
						options: { reasoningEffort: "medium" },
					},
				],
			},
			{
				name: "general",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{
						executor: "t3",
						model: "codex/gpt-6.2-sol",
						tier: "general",
						options: { reasoningEffort: "medium" },
					},
				],
			},
		],
		workModels: [],
	},
};

const sampleRunnerPolicyRevisions: RunnerPolicyRevision[] = [
	{
		revision: 1,
		updatedAt: T4,
		updatedBy: "local-owner",
		reason: "Initial organization runner policy",
		policy: SAMPLE_RUNNER_POLICY,
	},
];

export const machineHandlers: Record<string, (input: never) => unknown> = {
	"machines/list": () => ({
		machines: [
			{
				machineName: "studio-mac",
				online: true,
				cliVersion: "0.28.0",
				executors: ["codex", "opencode", "devin"],
				machineTools: ["read_file", "edit_file", "run_command"],
				lastSeenAt: new Date(minutesAgo(1)).toISOString(),
			},
			{
				machineName: "build-box",
				online: false,
				cliVersion: null,
				executors: ["codex"],
				machineTools: ["read_file"],
				lastSeenAt: new Date(minutesAgo(60)).toISOString(),
			},
		] satisfies Machine[],
	}),
	"machines/browserChat": (input: { tediId: string | null }) => {
		const tedi = TEDIS.find(({ id }) => id === input.tediId) ?? TEDIS[0]!;
		return {
			organization: "local",
			chat: "a".repeat(64),
			tedi: { id: tedi.id, name: tedi.displayName ?? tedi.name },
		};
	},
	"machines/listDevices": () => ({
		devices: LOCAL_LINKED_MACS.map((device) => ({ ...device })),
	}),
	"machines/revokeDevice": (input: { deviceId: string }) => {
		const index = LOCAL_LINKED_MACS.findIndex(
			(device) => device.deviceId === input.deviceId,
		);
		if (index < 0) throw new RpcError("NOT_FOUND", "No such linked computer");
		LOCAL_LINKED_MACS.splice(index, 1);
		return { deviceId: input.deviceId, revokedAt: new Date().toISOString() };
	},
	"machines/listToolCalls": (input: {
		order?: string;
		writesOnly?: boolean;
		limit?: number;
	}) => {
		const calls: ListedMachineToolCall[] = [
			{
				callId: fid("65", 3),
				machine: "studio-mac",
				tool: "read_file",
				input: { path: "docs/reports/churn-cohort.md" },
				requestedBy: { type: "tedi", id: TEDIS[0]!.id },
				status: "done",
				createdAt: new Date(minutesAgo(12)).toISOString(),
			},
			{
				callId: fid("65", 4),
				machine: "studio-mac",
				tool: "run_command",
				input: { workspace: "paging-fix", command: "bun test paging.test.ts" },
				requestedBy: { type: "tedi", id: TEDIS[0]!.id },
				status: "done",
				createdAt: new Date(minutesAgo(4)).toISOString(),
			},
		];
		const included = input.writesOnly === false ? calls : calls.slice(1);
		return {
			from: new Date(minutesAgo(24 * 60)).toISOString(),
			until: new Date().toISOString(),
			calls: (input.order === "newest" ? included.reverse() : included).slice(
				0,
				input.limit ?? 50,
			),
			nextCursor: null,
		};
	},
	"dispatcherHealth/list": () => ({
		reportedAt: new Date().toISOString(),
		data: ["codex", "opencode", "devin"].map((executor, index) => ({
			reporterId: "workstation",
			machineName: "studio-mac",
			duty:
				index === 0
					? {
							id: executor,
							kind: "service",
							state: "running",
							observedAt: new Date(minutesAgo(0)).toISOString(),
							lastRunAt: null,
							lastExitAt: null,
							lastExitCode: null,
							lastExecutor: executor,
							restartsLastHour: 0,
							retryAt: null,
							lastProblem: null,
							activity: {
								current: [
									{
										id: workItemId(1),
										title: WORK_ITEMS.find((item) => item.id === workItemId(1))
											?.title,
										phase: "working",
									},
								],
								currentCount: 1,
								waiting: [],
								nextCheckAt: null,
								lastCompleted: null,
							},
						}
					: null,
			lane: executor,
			executor,
			running: true,
			observedAt: new Date(
				Date.now() - (index === 2 ? 600_000 : 10_000),
			).toISOString(),
			reportedAt: new Date().toISOString(),
			lastAdmissionAt: null,
			topReason:
				index === 1 ? { reason: "Waiting for approval", count: 2 } : null,
			ageSeconds: index === 2 ? 600 : 10,
			staleAfterSeconds: 300,
			stale: index === 2,
		})),
	}),
	"dispatcherHealth/getRunnerPolicy": () => ({
		current: sampleRunnerPolicyRevisions[0] ?? null,
		...(sampleRunnerPolicyRevisions.length === 0
			? { inherited: SAMPLE_RUNNER_POLICY }
			: {}),
	}),
	"dispatcherHealth/listRunnerPolicyRevisions": (input?: {
		beforeRevision?: number;
		limit?: number;
	}) => ({
		revisions: sampleRunnerPolicyRevisions
			.filter((r) =>
				input?.beforeRevision === undefined
					? true
					: r.revision < input.beforeRevision,
			)
			.slice(0, input?.limit ?? 20),
	}),
	"dispatcherHealth/setRunnerPolicy": (input: {
		expectedRevision: number;
		policy: OrganizationRunnerPolicy;
		reason?: string;
	}) => {
		const latest = sampleRunnerPolicyRevisions[0]?.revision ?? 0;
		if (input.expectedRevision !== latest) {
			throw new RpcError(
				"CONFLICT",
				"Runner policy changed. Read its current revision before saving again.",
			);
		}
		const saved: RunnerPolicyRevision = {
			revision: latest + 1,
			updatedAt: new Date().toISOString(),
			updatedBy: "local-owner",
			reason: input.reason ?? null,
			policy: input.policy,
		};
		sampleRunnerPolicyRevisions.unshift(saved);
		return saved;
	},
	"workItems/listResourcePools": (input: {
		resourceKey?: string;
		saturatedOnly?: boolean;
	}) => ({
		data: ["Workshop browser", "Shared review workstation"]
			.map((resourceKey, index) => ({
				pool: {
					id: fid("b2", index + 1),
					orgId: ORG_ID,
					resourceKey,
					allocationMode: "capacity",
					capacity: 2,
					ownerRef: null,
					createdAt: T0,
					updatedAt: null,
					version: 1,
				},
				activeReserved: index === 0 ? 2 : 0,
				effectiveAvailable: index === 0 ? 0 : 2,
				holders:
					index === 0
						? [
								{
									attemptId: fid("b4", 1),
									workItemId: workItemId(1),
									workTitle:
										"Coordinate the fictional west warehouse overnight capacity handoff",
									executorType: "tedi",
									executorId: TEDI_NOVA,
									externalSessionKey: `external:session_${"x".repeat(96)}`,
									quantity: 2,
									// Whole minutes, so two reads of the same pool agree.
									expiresAt: new Date(
										Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000,
									).toISOString(),
								},
							]
						: [],
				holdersTruncated: false,
			}))
			.filter(
				(row) =>
					(!input?.resourceKey || input.resourceKey === row.pool.resourceKey) &&
					(!input?.saturatedOnly || row.effectiveAvailable === 0),
			),
		nextCursor: null,
		observedAt: new Date().toISOString(),
	}),
	"workItems/listBudgetEnvelopes": () => ({
		data: [0, 1].map((index) => ({
			envelope: {
				id: fid("b3", index + 1),
				orgId: ORG_ID,
				scopeType: "project",
				scopeId: fid("76", index + 1),
				// The second sample is a used-up credit budget.
				currency: index === 0 ? "USD" : "credits",
				mode: "stop",
				enabled: true,
				alertedPercent: index === 0 ? 0 : 100,
				limitMicros: 10_000_000,
				reservationMicros: index === 0 ? 1_000_000 : 0,
				createdAt: T0,
				updatedAt: null,
				version: 1,
			},
			committedMicros: index === 0 ? 2_000_000 : 10_000_000,
			availableMicros: index === 0 ? 8_000_000 : 0,
		})),
		nextCursor: null,
		observedAt: new Date().toISOString(),
	}),
	"workInteractions/outbound/list": () => [LOCAL_OUTBOUND],
	"workInteractions/outbound/get": () => LOCAL_OUTBOUND,
	"workInteractions/outbound/accounts": () => [],
	"workInteractions/outbound/policy": () => ({ routes: [] }),
	"workInteractions/outbound/profile": () => ({
		decisionCount: 0,
		approvalCount: 0,
		preferences: [],
		approvals: [],
		lessons: [],
		sentExamples: 0,
		sentStyleHints: [],
	}),
};
