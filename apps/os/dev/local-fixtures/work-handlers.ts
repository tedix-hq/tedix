/**
 * Local fixture handlers: Work item, project, agent session, interaction and
 * attention procedures.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	ListedMachineToolCall,
	Machine,
	MachineDevice,
} from "@tedix/api-contract/schemas/machines";
import type * as z from "zod";
import type { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import type {
	OrganizationRunnerPolicy,
	RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import type { WorkCaseDetailSchema } from "@tedix/api-contract/schemas/work-cases";

import {
	attentionFixture,
	getAttentionFixtureLayout,
	updateAttentionFixtureLayout,
	visitAttentionFixture,
} from "../attention-fixtures";
import { workMapFixture } from "../work-map-fixture";
import { officeActivityFixture } from "../office-activity-fixture";
import type { AttentionLayout } from "@tedix/api-contract/schemas/attention-layout";
import { LOCAL_OUTBOUND } from "../outbound-fixture";
import { decisionGraphFixture } from "../decision-graph-fixture";
import {
	fid,
	ORG_ID,
	RpcError,
	SKILL_REVENUE,
	T0,
	T1,
	T4,
	T5,
	TEDI_MILES,
	TEDI_NOVA,
} from "./core";
import { paginate, type Pagination } from "./lookups";
import {
	LOCAL_KNOCKS,
	LOCAL_LESSONS,
	localAgentSessions,
	localKnockDetail,
	localKnockRow,
	localProjectContributors,
	localSnoozes,
	localStewardRoutes,
} from "./office";
import { LOCAL_CASE_ITEMS, localCases } from "./policies";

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
import { TEDIS } from "./tedis";
import {
	localProject,
	orgGraphHealthFor,
	OWNER_BRIEF,
	PROJECTS,
	WORK_ATTEMPTS,
	WORK_GRAPH_HEALTH,
	WORK_ITEM_RELATIONS,
	WORK_ITEMS,
	workItemId,
	workItemsInScope,
	workItemSummary,
} from "./work";

/**
 * Run logs for the task page: Work Item 1 has a run in progress with one
 * follow-up still waiting, Work Item 4 has a finished run. Times ride on the
 * dev server's clock so "started 4m ago" stays true however long it runs.
 */
const LOCAL_RUN_USER = "local-user";
const FINISHED_RUN_ATTEMPT_ID = fid("47", 9);
type LocalRunMessage = {
	id: string;
	attemptId: string;
	kind: "follow_up" | "stop";
	body: string;
	senderType: "user";
	senderId: string;
	interrupt: boolean;
	createdAt: string;
	deliveredAt: string | null;
	appliedAt: string | null;
};
const localRunMessages: LocalRunMessage[] = [];
const SAMPLE_RUNNER_POLICY: OrganizationRunnerPolicy = {
	runners: ["any-local", "codex", "claude-code", "opencode", "tedi", "t3"],
	routing: {
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		decide: "clef",
		explorationShare: 0.15,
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
const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;
const localRunSteps = (workItem: string) => {
	const step = (
		seq: number,
		minutes: number,
		kind:
			| "started"
			| "message"
			| "command"
			| "tool"
			| "file_change"
			| "error"
			| "finished",
		text: string,
	) => ({ seq, at: Math.trunc(minutesAgo(minutes)), kind, text });
	// The sample agent asks back when the newest follow-up mentions a
	// question, so the answer controls can be tried: send "Ask me a question".
	// The answer is the next follow-up, and the question leaves the log.
	const newest = localRunMessages
		.filter((message) => message.kind === "follow_up")
		.at(-1);
	const asked =
		newest && /\bquestion\b/i.test(newest.body)
			? [
					{
						seq: 8,
						at: Date.parse(newest.createdAt) + 1,
						kind: "question" as const,
						text: "Should the last page be empty or left out when the rows divide evenly?",
						choices: ["Leave it out", "Keep it empty"],
					},
				]
			: [];
	if (workItem === workItemId(1))
		return [
			step(0, 4, "started", "The agent started working on this task."),
			step(
				1,
				3.8,
				"message",
				"I will read the cohort query first, then add paging and a test.",
			),
			step(2, 3.5, "command", 'rg -n "cohort" packages/reports/src (exit 0)'),
			step(3, 3, "tool", "reports.read_query"),
			step(4, 2.2, "file_change", "packages/reports/src/churn-cohort.ts"),
			step(5, 1.5, "command", "bun test churn-cohort (exit 1)"),
			step(6, 1.4, "error", "One test failed: the last page came back empty."),
			step(7, 0.5, "message", "The page size was off by one. Fixing it now."),
			...asked,
		];
	if (workItem === workItemId(4))
		return [
			step(0, 20, "started", "The agent started working on this task."),
			step(1, 19, "tool", "sheets.read_range"),
			step(2, 16, "message", "Week 32 revenue is in. Writing the summary."),
			step(3, 13, "file_change", "summaries/week-32.md"),
			step(4, 12, "finished", "Succeeded"),
		];
	return [];
};
const localRunAttempts = (workItem: string) => [
	...WORK_ATTEMPTS.filter((attempt) => attempt.workItemId === workItem).map(
		(attempt) => ({
			...attempt,
			startedAt: new Date(minutesAgo(4)).toISOString(),
			heartbeatAt: new Date(minutesAgo(0.2)).toISOString(),
		}),
	),
	...(workItem === workItemId(4)
		? [
				{
					...WORK_ATTEMPTS[0]!,
					id: FINISHED_RUN_ATTEMPT_ID,
					workItemId: workItem,
					runtimeState: "finished" as const,
					outcome: "succeeded" as const,
					startedAt: new Date(minutesAgo(20)).toISOString(),
					heartbeatAt: new Date(minutesAgo(12)).toISOString(),
					finishedAt: new Date(minutesAgo(12)).toISOString(),
					summary: "Published the week-32 revenue summary.",
				},
			]
		: []),
];
const localLiveRun = (workItem: string) => {
	const attempt = localRunAttempts(workItem)[0];
	const stopped = localRunMessages.some(
		(message) => message.attemptId === attempt?.id && message.kind === "stop",
	);
	return attempt && attempt.outcome === null && !stopped ? attempt : undefined;
};
/** `senderId` is the signed-in person of the sample data in use. */
export const sendLocalRunMessage = (
	workItem: string,
	kind: "follow_up" | "stop",
	body: string,
	senderId: string,
	interrupt = false,
) => {
	const attempt = localLiveRun(workItem);
	if (!attempt) throw new RpcError("CONFLICT", "No run is in progress");
	const message: LocalRunMessage = {
		id: crypto.randomUUID(),
		attemptId: attempt.id,
		kind,
		body,
		senderType: "user",
		senderId,
		interrupt,
		createdAt: new Date().toISOString(),
		deliveredAt: null,
		appliedAt: null,
	};
	localRunMessages.push(message);
	const { attemptId: _attemptId, ...stored } = message;
	return stored;
};

export const localExternalAgentPrincipal = {
	id: fid("ea", 1),
	organizationId: ORG_ID,
	key: "sample-fixture-agent",
	displayName: "Sample fixture agent",
	status: "active",
	credentialBindingType: "api_key",
	credentialBindingId: "sample-fixture-binding",
	createdByType: "user",
	createdById: "sample-operator",
	metadata: {} as Record<string, JsonValue>,
	createdAt: T1,
	updatedAt: T5,
	platform: null,
	representedUserId: null,
	allowedScopes: null,
	expiresAt: null,
	lastSeenAt: T5,
};

const LOCAL_GOALS = [
	{
		id: fid("d5", 1),
		tediId: null,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "dev-operator",
		orgId: ORG_ID,
		purposeCharterId: null,
		title: "Customers trust every recommendation",
		description: null,
		approach: null,
		successCriteria:
			"Every recommendation is timely, evidence-backed, and easy to act on.",
		constraints: null,
		type: "standing" as const,
		status: "active" as const,
		riskLevel: "medium" as const,
		priority: 1,
		gateConfig: null,
		budgetConfig: null,
		progress: null,
		createdAt: T0,
		updatedAt: null,
		completedAt: null,
	},
];

/** Wake times of proposals snoozed in this local session. */
const LOCAL_SNOOZES = new Map<string, string>();
/** Proposals declined or closed as duplicates in this local session. */
const LOCAL_TRIAGE_EXITS = new Set<string>();
/** Tasks given a project in this local session, by Work Item id. */
const LOCAL_PROJECT_MOVES = new Map<string, string>();

function localProposal(id: string) {
	const item = WORK_ITEMS.find((row) => row.id === id);
	if (!item) throw new RpcError("NOT_FOUND", "Work item not found");
	if (item.disposition !== "proposed" || LOCAL_TRIAGE_EXITS.has(id))
		throw new RpcError(
			"CONFLICT",
			"Only proposed work can leave triage this way",
		);
	return item;
}

/** The sample board stays as seeded; only the triage lists drop the item. */
function cancelLocalProposal(id: string) {
	const item = localProposal(id);
	LOCAL_TRIAGE_EXITS.add(id);
	return {
		...item,
		disposition: "cancelled" as const,
		cancelledAt: new Date().toISOString(),
	};
}

const LOCAL_HEALTH_JUDGMENTS: Array<
	Record<string, unknown> & { projectId: string }
> = [];

export const workHandlers: Record<string, (input: never) => unknown> = {
	"decisionGraph/getContext": (input: { cardId: string }) =>
		decisionGraphFixture(input.cardId),
	"decisionGraph/listAgentDecisions": () => ({
		decisions: [],
		classes: [],
		summary: "No recent agent decisions.",
	}),
	"workMap/read": () => workMapFixture(),
	"workInteractions/listDecidedForYou": () => ({ data: [], nextBefore: null }),
	"attention/listDeckCards": () => ({
		cards: [],
		count: 0,
		complete: true,
		observedAt: new Date().toISOString(),
	}),
	"tediObjectives/list": (input: Pagination | undefined) =>
		paginate(LOCAL_GOALS, input),
	"workItems/listCases": (input: {
		stages?: string[];
		projectId?: string;
	}) => ({
		data: localCases()
			.filter(
				(row) =>
					(!input?.stages || input.stages.includes(row.stage)) &&
					(!input?.projectId || input.projectId === row.projectId),
			)
			.map((row) => {
				const dispositions = LOCAL_CASE_ITEMS.filter(
					(item) => item.caseId === row.id,
				).map(
					(item) =>
						WORK_ITEMS.find((workItem) => workItem.id === item.workItemId)
							?.disposition,
				);
				const openItemCount = dispositions.filter(
					(disposition) =>
						disposition === "proposed" || disposition === "accepted",
				).length;
				const finishedItemCount = dispositions.filter(
					(disposition) => disposition === "completed",
				).length;
				return {
					...row,
					openItemCount,
					finishedItemCount,
					cancelledItemCount: dispositions.filter(
						(disposition) => disposition === "cancelled",
					).length,
					totalItemCount: openItemCount + finishedItemCount,
				};
			}),
		nextCursor: null,
	}),
	"workItems/getCase": (input: {
		caseId: string;
		includeTimeline?: boolean;
	}): z.output<typeof WorkCaseDetailSchema> => {
		const workCase = localCases().find((row) => row.id === input.caseId);
		if (!workCase) throw new RpcError("NOT_FOUND", "Case not found");
		const links = LOCAL_CASE_ITEMS.filter((row) => row.caseId === input.caseId);
		return {
			workCase,
			notes: [],
			...(input.includeTimeline && {
				timeline: WORK_ITEMS.filter((item) =>
					links.some((link) => link.workItemId === item.id),
				).map(({ id, title, disposition, completedAt, cancelledAt }) => ({
					id,
					title,
					disposition,
					startedAt:
						WORK_ATTEMPTS.filter((attempt) => attempt.workItemId === id)
							.map((attempt) => attempt.startedAt)
							.sort()[0] ?? null,
					endedAt: completedAt ?? cancelledAt,
				})),
			}),
			items: {
				data: links,
				nextCursor: null,
			},
		};
	},
	"workItems/attachCaseWorkItem": (input: {
		caseId: string;
		workItemId: string;
		rationale?: string;
	}) => {
		const row = {
			id: fid("b3", LOCAL_CASE_ITEMS.length + 1),
			orgId: ORG_ID,
			caseId: input.caseId,
			workItemId: input.workItemId,
			rationale: input.rationale ?? null,
			discoveredAt: new Date().toISOString(),
		};
		LOCAL_CASE_ITEMS.push(row);
		return row;
	},
	"workItems/detachCaseWorkItem": (input: {
		caseId: string;
		workItemId: string;
	}) => {
		const index = LOCAL_CASE_ITEMS.findIndex(
			(row) =>
				row.caseId === input.caseId && row.workItemId === input.workItemId,
		);
		if (index < 0) throw new RpcError("NOT_FOUND", "Work Item is not attached");
		const [removed] = LOCAL_CASE_ITEMS.splice(index, 1);
		return removed;
	},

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
	"machines/listDevices": () => ({
		devices: LOCAL_LINKED_MACS.map((device) => ({ ...device })),
	}),
	"machines/revokeDevice": (input: { deviceId: string }) => {
		const index = LOCAL_LINKED_MACS.findIndex(
			(device) => device.deviceId === input.deviceId,
		);
		if (index < 0) throw new RpcError("NOT_FOUND", "No such linked Mac");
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
	}) => ({
		revisions: sampleRunnerPolicyRevisions.filter((r) =>
			input?.beforeRevision === undefined
				? true
				: r.revision < input.beforeRevision,
		),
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
	"workAgentSessions/attention": (input: { workspaceId?: string }) =>
		attentionFixture(input.workspaceId),
	"workAgentSessions/getAttentionLayout": () => getAttentionFixtureLayout(),
	"workAgentSessions/updateAttentionLayout": (input: {
		layout: AttentionLayout;
		expectedRevision: number;
	}) => updateAttentionFixtureLayout(input),
	"workAgentSessions/visitAttention": () => visitAttentionFixture(),
	"workAgentSessions/list": (input: { includeEnded?: boolean } | undefined) =>
		localAgentSessions(input?.includeEnded),
	"workAgentSessions/listRequests": () => ({ data: [] }),
	"workAgentSessions/listOperations": () => officeActivityFixture(),
	"workAgentSessions/contributors": (input: { projectId: string }) =>
		localProjectContributors(input.projectId),
	// Sample data has no automatic follow-up reminders to close.
	"workInteractions/dismissReminders": () => ({ dismissed: [] }),
	"workInteractions/snooze": (input: {
		requestId: string;
		expectedVersion: number;
		until: string;
	}) => {
		const detail = localKnockDetail(input.requestId);
		if (
			!detail ||
			detail.request.version !== input.expectedVersion ||
			detail.request.state !== "open" ||
			Date.parse(input.until) <= Date.now()
		)
			throw new RpcError("CONFLICT", "Card changed or invalid wake time");
		localSnoozes.set(input.requestId, input.until);
		return {
			...detail.request,
			metadata: {
				...detail.request.metadata,
				followThrough: { snoozedUntil: input.until },
			},
		};
	},
	"workInteractions/delegateToSteward": (input: {
		requestId: string;
		expectedRequestVersion: number;
		reason: string;
	}) => {
		const detail = localKnockDetail(input.requestId);
		if (
			!detail ||
			detail.request.version !== input.expectedRequestVersion ||
			detail.request.state !== "open" ||
			localStewardRoutes.has(input.requestId)
		)
			throw new RpcError("CONFLICT", "Question is no longer delegatable");
		localStewardRoutes.add(input.requestId);
		const steward = "00000000-0000-4000-8000-0000000000c7";
		return {
			request: {
				...detail.request,
				version: detail.request.version + 1,
				requestedFromType: "tedi",
				requestedFromId: steward,
				metadata: {
					...detail.request.metadata,
					delegation: {
						toTediId: steward,
						reason: input.reason,
						via: "steward",
					},
				},
			},
			steward: { id: steward, name: "CTO" },
			woken: false,
		};
	},
	"workInteractions/listInbox": (
		input: { states?: string[]; urgency?: string } | undefined,
	) => ({
		data: LOCAL_KNOCKS.filter(
			(knock) =>
				!localStewardRoutes.has(fid("a7", knock.n)) &&
				(knock.state !== "open" ||
					(localSnoozes.get(fid("a7", knock.n)) ?? "") <=
						new Date().toISOString()) &&
				(!input?.states || input.states.includes(knock.state)) &&
				(!input?.urgency || input.urgency === knock.urgency),
		).map(localKnockRow),
		nextCursor: null,
		hasMore: false,
		observedAt: new Date().toISOString(),
	}),
	// Sample decisions are already seeded; refreshing never creates duplicates.
	"workInteractions/refreshDecisionSources": () => ({
		created: 0,
		superseded: 0,
		scanned: WORK_ITEMS.length,
		hasMore: false,
	}),
	"workInteractions/get": (input: { requestId: string }) =>
		localKnockDetail(input.requestId),
	"agentTurnTriage/getReplyDraftAcceptance": () => ({
		byTurnType: [
			{
				turnType: "ship",
				drafts: 3,
				decided: 1,
				accepted: 0,
				edited: 1,
				replaced: 0,
				rate: 0,
				eligible: false,
				autoSent: 2,
				autoFollowedUp: 1,
				overridden: 0,
				overrideRate: 0,
			},
		],
		policy: { minDrafts: 50, minRate: 0.9 },
	}),
	"agentTurnTriage/getCaptureHealth": () => ({
		turns: 14,
		drafts: 6,
		lessons: 9,
	}),
	"agentTurnTriage/getReplyDraftLeaderboard": () => {
		const score = (
			answered: number,
			autoSent: number,
			stood: number,
			corrected: number,
			avgReplySeconds: number | null,
		) => ({
			answered,
			autoSent,
			stood,
			corrected,
			steered: 0,
			avgReplySeconds,
		});
		return {
			tedis: [
				{
					tediId: TEDI_NOVA,
					name: "Nova",
					avatar: null,
					week: score(14, 9, 11, 2, 38),
					today: score(3, 2, 3, 0, 31),
					level: {
						stage: "apprentice" as const,
						nextStage: "operator" as const,
						stood: 12,
						corrected: 1,
						target: 25,
						minStandingRate: 0.9,
						streakDays: 4,
					},
				},
				{
					tediId: TEDI_MILES,
					name: "Miles",
					avatar: null,
					week: score(6, 2, 4, 1, 52),
					today: score(1, 0, 0, 1, 64),
					level: null,
				},
			],
		};
	},
	"agentTurnTriage/listLessons": () => ({
		lessons: LOCAL_LESSONS.map((lesson) => {
			const added = new Date(
				Date.now() - lesson.addedMinutesAgo * 60_000,
			).toISOString();
			return {
				id: fid("b1", lesson.n),
				fromCallerFeedback: true,
				text: lesson.text,
				addedAt: added,
				learnedFrom: lesson.replies
					? { replies: lesson.replies, lastReplyAt: added, fromCaller: true }
					: null,
			};
		}),
	}),

	// --- activity ---
	"workItems/list": (
		input:
			| {
					disposition?: string;
					excludeDisposition?: string;
					openOnly?: boolean;
					withoutWorkGroup?: boolean;
					goalId?: string;
					workKind?: string;
					projectId?: string;
					idPrefix?: string;
					titleContains?: string;
					mattersThrough?: string;
					needsProject?: true;
					awaitingApprovalBy?: string;
					limit?: number;
					offset?: number;
			  }
			| undefined,
	) =>
		paginate(
			WORK_ITEMS.filter(
				(row) =>
					// Handed-in work that waits for a person's approval, as the API reads it.
					(input?.awaitingApprovalBy === undefined ||
						(row.disposition === "accepted" &&
							row.handedInAt !== null &&
							(row.reviewPolicy as string) === "approval" &&
							row.reviewerType === "user")) &&
					(!input?.needsProject ||
						(row.metadata?.needsProject === true &&
							!LOCAL_PROJECT_MOVES.has(row.id))) &&
					(input?.mattersThrough === undefined ||
						row.priority === "urgent" ||
						row.priority === "high" ||
						([row.deadline, row.dueDate] as (string | null)[]).some(
							(due) => due != null && due <= input.mattersThrough!,
						)) &&
					(input?.disposition === undefined ||
						row.disposition === input.disposition) &&
					row.disposition !== input?.excludeDisposition &&
					(!input?.openOnly ||
						row.disposition === "proposed" ||
						row.disposition === "accepted") &&
					(!input?.withoutWorkGroup ||
						!LOCAL_CASE_ITEMS.some((item) => item.workItemId === row.id)) &&
					(!input?.goalId ||
						row.objectiveId === input.goalId ||
						PROJECTS.some(
							(project) =>
								project.id === row.projectId &&
								project.objectiveId === input.goalId,
						)) &&
					(input?.workKind === undefined || row.workKind === input.workKind) &&
					(input?.projectId === undefined ||
						row.projectId === input.projectId) &&
					(input?.idPrefix === undefined ||
						row.id.startsWith(input.idPrefix.toLowerCase())) &&
					(input?.titleContains === undefined ||
						row.title
							.toLowerCase()
							.includes(input.titleContains.toLowerCase())),
			).map((row) => ({ ...row, latestAttempt: null })),
			input,
		),
	"workItems/listTriage": (
		input: { projectId?: string; limit?: number; offset?: number } | undefined,
	) => {
		const now = new Date().toISOString();
		const proposed = WORK_ITEMS.filter(
			(row) =>
				row.disposition === "proposed" && !LOCAL_TRIAGE_EXITS.has(row.id),
		);
		const waiting = proposed.filter(
			(row) => (LOCAL_SNOOZES.get(row.id) ?? "") <= now,
		);
		const counts = new Map<string | null, number>();
		for (const row of waiting)
			counts.set(
				row.projectId ?? null,
				(counts.get(row.projectId ?? null) ?? 0) + 1,
			);
		return {
			...paginate(
				waiting.filter(
					(row) => (row.projectId ?? null) === (input?.projectId ?? null),
				),
				input,
			),
			queues: [...counts].map(([projectId, count]) => ({ projectId, count })),
			snoozed: proposed.length - waiting.length,
		};
	},
	// The sample board stays as seeded; a moved task only leaves "Needs a project".
	"workItems/updateSpecification": (input: {
		id: string;
		projectId?: string;
	}) => {
		const item = WORK_ITEMS.find((row) => row.id === input.id);
		if (!item) throw new RpcError("NOT_FOUND", "Work item not found");
		if (!input.projectId) return item;
		if (!PROJECTS.some((row) => row.id === input.projectId))
			throw new RpcError("NOT_FOUND", "Project not found");
		LOCAL_PROJECT_MOVES.set(item.id, input.projectId);
		return {
			...item,
			projectId: input.projectId,
			metadata: null,
			version: item.version + 1,
		};
	},
	"workItems/decline": (input: { id: string }) => cancelLocalProposal(input.id),
	"workItems/markDuplicate": (input: {
		id: string;
		duplicateOfWorkItemId: string;
	}) => {
		if (!WORK_ITEMS.some((row) => row.id === input.duplicateOfWorkItemId))
			throw new RpcError("NOT_FOUND", "Work item not found");
		return cancelLocalProposal(input.id);
	},
	"workItems/snooze": (input: { id: string; until: string | null }) => {
		const item = localProposal(input.id);
		if (input.until) LOCAL_SNOOZES.set(item.id, input.until);
		else LOCAL_SNOOZES.delete(item.id);
		return {
			...item,
			metadata: input.until ? { triageSnoozedUntil: input.until } : {},
		};
	},
	// Work item detail: the record and its project brief; the ledgers are empty.
	"workItems/getById": (input: { id: string }) => {
		const workItem = WORK_ITEMS.find((row) => row.id.startsWith(input.id));
		if (!workItem) throw new RpcError("NOT_FOUND", "Work item not found");
		const project = PROJECTS.find((row) => row.id === workItem.projectId);
		return {
			workItem,
			project: project
				? {
						id: project.id,
						name: project.name,
						description: project.description,
					}
				: null,
			epics: localCases().filter((workCase) =>
				LOCAL_CASE_ITEMS.some(
					(item) =>
						item.caseId === workCase.id && item.workItemId === workItem.id,
				),
			),
			comments: [],
			evidence: [],
			evidenceNextCursor: null,
		};
	},
	"workItems/matchRules": (input: { id: string }) => ({
		workItemId: input.id,
		checked: 0,
		rules: [],
	}),
	"workItems/getReadiness": (input: { id: string }) => ({
		workItemId: input.id,
		state: "ready" as const,
		ready: true,
		reasons: [],
		derivedAt: T5,
		gates: [],
	}),
	// Sample Work was filed by people, so Tedix recorded no proposal verdict.
	"workItems/getProposalVerdict": () => null,
	// The sample company has no failed or expired Work to recover.
	"workItems/listRecoveryProjection": () => ({
		data: [],
		nextCursor: null,
		hasMore: false,
		observedAt: new Date().toISOString(),
	}),
	// Accepted queue: items with a live attempt read as already running.
	"workItems/listReadinessProjection": (
		input:
			| {
					projectId?: string;
					workKind?: string;
					limit?: number;
					workItemIds?: string[];
			  }
			| undefined,
	) => {
		const rows = WORK_ITEMS.filter(
			(row) =>
				row.disposition === "accepted" &&
				(input?.workItemIds === undefined ||
					input.workItemIds.includes(row.id)) &&
				(input?.projectId === undefined || row.projectId === input.projectId) &&
				(input?.workKind === undefined || row.workKind === input.workKind),
		);
		const limit = input?.limit ?? 25;
		return {
			data: rows.slice(0, limit).map((row) => {
				const running = WORK_ATTEMPTS.some(
					(attempt) => attempt.workItemId === row.id,
				);
				return {
					workItem: {
						...workItemSummary(row),
						createdAt: row.createdAt,
						updatedAt: row.updatedAt,
					},
					readiness: {
						workItemId: row.id,
						state: running ? ("already_running" as const) : ("ready" as const),
						ready: !running,
						reasons: running
							? [
									{
										code: "already_running" as const,
										detail: "An attempt is already running.",
									},
								]
							: [],
						derivedAt: T5,
						gates: [],
					},
				};
			}),
			nextCursor: null,
			hasMore: rows.length > limit,
			observedAt: T5,
		};
	},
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
			})),
			nextCursor: null,
			hasMore: rows.length > limit,
		};
	},
	"projects/list": (input: Pagination | undefined) => paginate(PROJECTS, input),
	"projects/get": (input: { id: string }) => ({
		...localProject(input.id),
		objective: null,
	}),
	"projects/update": (input: { id: string; targetDate?: string | null }) => {
		const row = localProject(input.id);
		if (input.targetDate !== undefined) row.targetDate = input.targetDate;
		row.updatedAt = new Date().toISOString();
		return row;
	},
	"projects/getTodayTotals": (input: {
		id: string;
		since: string;
		until: string;
	}) => {
		const items = workItemsInScope(localProject(input.id).id);
		const count = (field: "completedAt" | "landedAt" | "createdAt") =>
			items.filter((item) => {
				const at = Date.parse(item[field] ?? "");
				return at >= Date.parse(input.since) && at < Date.parse(input.until);
			}).length;
		return {
			work: {
				completed: count("completedAt"),
				landed: count("landedAt"),
				opened: count("createdAt"),
			},
		};
	},
	"projects/getRollup": (input: { id: string }) => {
		const items = workItemsInScope(localProject(input.id).id);
		const done = items.filter((row) => row.disposition === "completed").length;
		const byDisposition: Record<string, number> = {};
		for (const row of items)
			byDisposition[row.disposition] =
				(byDisposition[row.disposition] ?? 0) + 1;
		return {
			projectId: input.id,
			total: items.length,
			byDisposition,
			byWorkKind: {},
			percentDone: items.length ? done / items.length : 0,
			aggregateDisposition: items.length ? "accepted" : "empty",
			distinctExecutors: [],
			topLevelItems: items.map(({ id, workKind, title, disposition }) => ({
				id,
				workKind,
				title,
				disposition,
			})),
			truncated: false,
		};
	},
	"projects/getPortfolio": () => ({
		data: PROJECTS.map((project) => {
			const items = workItemsInScope(project.id);
			const byDisposition: Record<string, number> = {};
			for (const row of items)
				byDisposition[row.disposition] =
					(byDisposition[row.disposition] ?? 0) + 1;
			const lead = TEDIS.find((tedi) => tedi.id === project.leadTediId);
			const next =
				items.find((row) => row.disposition === "accepted") ??
				items.find((row) => row.disposition === "proposed");
			return {
				project,
				leadTediName: lead ? lead.displayName || lead.name : null,
				total: items.length,
				byDisposition,
				next: next ? { id: next.id, title: next.title } : null,
				health: null,
				lastActivityAt: null,
			};
		}),
	}),
	"projects/getFactoryScoreboard": () => ({
		data: [
			{
				kind: "skill_loop" as const,
				id: SKILL_REVENUE,
				name: "Weekly revenue report",
				tediId: TEDI_MILES,
				tediName: "Miles",
				cron: "0 7 * * *",
				runs: 7,
				succeeded: 7,
				lastRunAt: "2026-10-08 07:00:00",
				outputs: 0,
				workClosed: 0,
				lastResult: null,
				paused: false,
				idle: true,
				verdict: "idle" as const,
				verdictReason:
					"Run run-revenue-7 succeeded but created no Work, comments or Output revisions.",
			},
		],
		since: "2026-10-01T00:00:00.000Z",
	}),
	"projects/listHealthJudgments": (input: { id: string }) => {
		localProject(input.id);
		return LOCAL_HEALTH_JUDGMENTS.filter((row) => row.projectId === input.id);
	},
	"projects/recordHealthJudgment": (input: {
		id: string;
		health: string;
		summary: string;
	}) => {
		const project = localProject(input.id);
		const row = {
			id: crypto.randomUUID(),
			orgId: project.orgId,
			projectId: input.id,
			health: input.health,
			summary: input.summary,
			judgedByType: "user",
			judgedById: "local-user",
			observedAt: new Date().toISOString(),
			targetAt: null,
		};
		LOCAL_HEALTH_JUDGMENTS.unshift(row);
		return row;
	},

	// --- work graph diagnostics ---
	"workItems/listRelations": (
		input: { projectId?: string; limit?: number } | undefined,
	) => {
		const ids = new Set(
			workItemsInScope(input?.projectId).map((row) => row.id),
		);
		const relations = WORK_ITEM_RELATIONS.filter(
			(row) =>
				input?.projectId === undefined ||
				(ids.has(row.fromWorkItemId) && ids.has(row.toWorkItemId)),
		);
		const limit = input?.limit ?? 500;
		return {
			relations: relations.slice(0, limit),
			truncated: relations.length > limit,
		};
	},
	"workItems/getOrgGraphHealth": (
		input: { projectId?: string; limit?: number } | undefined,
	) => orgGraphHealthFor(input?.projectId, input?.limit ?? 20),
	"workItems/getWorkGraphHealth": () => WORK_GRAPH_HEALTH,

	// --- purpose ---
	"organizationPurpose/getOwnerBrief": () => OWNER_BRIEF,
	"externalAgentIdentity/listPrincipals": () => [localExternalAgentPrincipal],
	"externalAgentIdentity/setWorkManagement": (input: {
		principalId: string;
		grant: z.infer<typeof ExternalAgentWorkManagementGrantSchema> | null;
	}) => {
		if (input.principalId !== localExternalAgentPrincipal.id)
			throw new RpcError("NOT_FOUND", "External-agent principal not found");
		if (input.grant === null)
			delete localExternalAgentPrincipal.metadata.workManagement;
		else localExternalAgentPrincipal.metadata.workManagement = input.grant;
		localExternalAgentPrincipal.updatedAt = new Date().toISOString();
		return localExternalAgentPrincipal;
	},
};
