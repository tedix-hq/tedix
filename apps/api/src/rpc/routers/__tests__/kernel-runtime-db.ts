/**
 * Shared migrated-SQLite database and fixtures for the kernel runtime router tests.
 * The vi.mock blocks stay in each test file because vitest hoists them per file.
 */
import { SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { createRouterClient } from "@orpc/server";
import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-evidence";
import {
	auditEvents,
	chatDispatchIdempotency,
	harnessSubjectTraceBundles,
	harnessSubjectVersions,
	kernelConversationGrants,
	kernelConversations,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	runtimeSubmissions,
	tediApprovalRequests,
	tediArtifacts,
	tediRuntimeEvents,
	tedis,
	workItemComments,
	workAttempts,
	workEvents,
	workItemRelations,
	workItems,
} from "@tedix/db/schema";
import { policyPacks } from "@tedix/db/schema/control-plane";
import { projects } from "@tedix/db/schema/projects";
import { tediApprovalExecutionReceipts } from "@tedix/db/schema/approval-simulations";
import { onTestFinished, vi } from "vite-plus/test";
import { createApiSqliteFixture } from "./api-sqlite";
import type { BaseContext } from "../../orpc";
import { kernelRuntimeContractRouter } from "../kernel-runtime";

export const ORG_ID = "org-1";
/** The organization's only project, so Home work has a place to live. */
export const PROJECT_ID = "00000000-0000-4000-8000-00000000a0e1";
export const NATIVE_EXECUTION_REQUIREMENT: ExecutionRequirement = {
	surface: "native",
	requiredCapabilities: ["repository_read"],
	fallbackSurface: "workstation",
	prohibitedSurfaces: [],
	satisfiable: true,
	reason: "The test work order is executable on the native agent surface.",
};
export const WORKSTATION_EXECUTION_REQUIREMENT: ExecutionRequirement = {
	surface: "workstation",
	requiredCapabilities: ["process"],
	fallbackSurface: null,
	prohibitedSurfaces: [],
	satisfiable: true,
	reason: "The test work order requires an interactive process.",
};

export type KernelRuntimeEventRow = typeof kernelRuntimeEvents.$inferSelect;
type KernelRuntimeEventInsert = typeof kernelRuntimeEvents.$inferInsert;
export type KernelRuntimeRunRow = typeof kernelRuntimeRuns.$inferSelect;
type KernelRuntimeRunInsert = typeof kernelRuntimeRuns.$inferInsert;
export type KernelConversationGrantRow =
	typeof kernelConversationGrants.$inferSelect;
export type KernelConversationRow = typeof kernelConversations.$inferSelect;
type KernelConversationInsert = typeof kernelConversations.$inferInsert;
export type TediApprovalRequestRow = typeof tediApprovalRequests.$inferSelect;
export type WorkItemRow = typeof workItems.$inferSelect;
type WorkItemInsert = typeof workItems.$inferInsert;
type WorkItemCommentRow = typeof workItemComments.$inferSelect;
type WorkItemCommentInsert = typeof workItemComments.$inferInsert;
export type WorkItemRelationRow = typeof workItemRelations.$inferSelect;
export type WorkAttemptRow = typeof workAttempts.$inferSelect;
type WorkEventRow = typeof workEvents.$inferSelect;
export type HarnessSubjectVersionRow =
	typeof harnessSubjectVersions.$inferSelect;
export type HarnessSubjectTraceBundleRow =
	typeof harnessSubjectTraceBundles.$inferSelect;
export type TediRow = Pick<
	typeof tedis.$inferSelect,
	| "runtimeStatus"
	| "displayName"
	| "id"
	| "name"
	| "organizationId"
	| "repoConfig"
	| "runtimeKind"
	| "slug"
>;
type ChatDispatchIdempotencyRow = typeof chatDispatchIdempotency.$inferSelect;

export function normalizeKernelConversationInsert(
	input: KernelConversationInsert,
): KernelConversationRow {
	return {
		id: input.id ?? `${input.organizationId}:${input.conversationId}`,
		organizationId: input.organizationId,
		conversationId: input.conversationId,
		title: input.title ?? null,
		titleSource: input.titleSource ?? null,
		channel: input.channel ?? null,
		origin: input.origin ?? null,
		workspaceId: input.workspaceId ?? null,
		workpieceKind: input.workpieceKind ?? null,
		workpieceId: input.workpieceId ?? null,
		lastMessageAt: input.lastMessageAt ?? "2026-06-06T08:00:00.000Z",
		messageCount: input.messageCount ?? 0,
		deletedAt: input.deletedAt ?? null,
		archivedAt: input.archivedAt ?? null,
		pinnedAt: input.pinnedAt ?? null,
		createdAt: input.createdAt ?? "2026-06-06T08:00:00.000Z",
		updatedAt: input.updatedAt ?? "2026-06-06T08:00:00.000Z",
	};
}

export function normalizeKernelRuntimeEventInsert(
	input: KernelRuntimeEventInsert,
): KernelRuntimeEventRow {
	return {
		id: input.id,
		organizationId: input.organizationId,
		kind: input.kind,
		conversationId: input.conversationId,
		runId: input.runId ?? null,
		messageId: input.messageId ?? null,
		causeEventId: input.causeEventId ?? null,
		delegatedTediId: input.delegatedTediId ?? null,
		childRunId: input.childRunId ?? null,
		sequence: input.sequence ?? null,
		delta: input.delta ?? null,
		payload: input.payload ?? null,
		runtimeBackend: input.runtimeBackend ?? "custom",
		runtimeExternalId: input.runtimeExternalId ?? null,
		runtimeExternalUrl: input.runtimeExternalUrl ?? null,
		runtimeMetadata: input.runtimeMetadata ?? null,
		createdAt: input.createdAt ?? "2026-06-06T08:00:00.000Z",
	};
}

export function normalizeKernelRuntimeRunInsert(
	input: KernelRuntimeRunInsert,
): KernelRuntimeRunRow {
	return {
		id: input.id,
		organizationId: input.organizationId,
		conversationId: input.conversationId,
		status: input.status ?? "queued",
		inputMessageId: input.inputMessageId ?? null,
		outputMessageId: input.outputMessageId ?? null,
		delegatedTediId: input.delegatedTediId ?? null,
		childRunId: input.childRunId ?? null,
		childConversationId: input.childConversationId ?? null,
		progressValue: input.progressValue ?? null,
		progressLabel: input.progressLabel ?? null,
		progressDetail: input.progressDetail ?? null,
		latestEventKind: input.latestEventKind ?? null,
		latestEventAt: input.latestEventAt ?? null,
		preview: input.preview ?? null,
		runtimeBackend: input.runtimeBackend ?? "custom",
		runtimeExternalId: input.runtimeExternalId ?? null,
		runtimeExternalUrl: input.runtimeExternalUrl ?? null,
		runtimeMetadata: input.runtimeMetadata ?? null,
		metadata: input.metadata ?? null,
		startedAt: input.startedAt ?? null,
		completedAt: input.completedAt ?? null,
		createdAt: input.createdAt ?? "2026-06-06T08:00:00.000Z",
		updatedAt:
			input.updatedAt ?? input.completedAt ?? "2026-06-06T08:00:00.000Z",
	};
}

export function normalizeWorkItemInsert(input: WorkItemInsert): WorkItemRow {
	return {
		id: input.id,
		orgId: input.orgId,
		title: input.title,
		description: input.description ?? null,
		disposition: input.disposition ?? "proposed",
		workKind: input.workKind ?? "other",
		riskLevel: input.riskLevel ?? "medium",
		acceptanceContract: input.acceptanceContract ?? null,
		requiredCapabilities: input.requiredCapabilities ?? [],
		requiredAuthorities: input.requiredAuthorities ?? [],
		resourceScopes: input.resourceScopes ?? [],
		budgetLimitMicros: input.budgetLimitMicros ?? null,
		priority: input.priority ?? "normal",
		accountableOwnerType: input.accountableOwnerType ?? null,
		accountableOwnerId: input.accountableOwnerId ?? null,
		stewardType: input.stewardType ?? null,
		stewardId: input.stewardId ?? null,
		reviewerType: input.reviewerType ?? null,
		reviewerId: input.reviewerId ?? null,
		objectiveId: input.objectiveId ?? null,
		workClass: input.workClass ?? null,
		purposeExceptionExpiresAt: input.purposeExceptionExpiresAt ?? null,
		projectId: input.projectId ?? null,
		parentWorkItemId: input.parentWorkItemId ?? null,
		sourceSessionKey: input.sourceSessionKey ?? null,
		sourceIntentId: input.sourceIntentId ?? null,
		dueDate: input.dueDate ?? null,
		deadline: input.deadline ?? null,
		provenance: input.provenance ?? {},
		metadata: input.metadata ?? {},
		createdAt: input.createdAt,
		updatedAt: input.updatedAt ?? null,
		acceptedAt: input.acceptedAt ?? null,
		completedAt: input.completedAt ?? null,
		cancelledAt: input.cancelledAt ?? null,
		version: input.version ?? 1,
	};
}

export function runningWorkAttempt(
	workItemId: string,
	executorId: string,
	runId: string,
): WorkAttemptRow {
	return {
		id: crypto.randomUUID(),
		workItemId,
		orgId: ORG_ID,
		executorType: "tedi",
		executorId,
		executorSessionId: null,
		externalSessionKey: null,
		runId,
		runtimeState: "running",
		outcome: null,
		attemptNumber: 1,
		startedAt: "2026-06-06T08:00:00.000Z",
		heartbeatAt: "2026-06-06T08:00:00.000Z",
		expiresAt: null,
		finishedAt: null,
		summary: null,
		version: 1,
		metadata: {},
	};
}

export function normalizeWorkItemCommentInsert(
	input: WorkItemCommentInsert,
): WorkItemCommentRow {
	return {
		id: input.id,
		workItemId: input.workItemId,
		orgId: input.orgId,
		authorType: input.authorType,
		authorId: input.authorId ?? null,
		body: input.body,
		eventType: input.eventType ?? "comment",
		metadata: input.metadata ?? {},
		createdAt: input.createdAt,
	};
}

export type PolicyPackRow = {
	definition: Record<string, unknown> | null;
	organizationId?: string;
	status?: string;
};

// Indexed event reads still target this fixture's runtime-event table.
export function isRuntimeEventSource(source: unknown): boolean {
	return (
		source === tediRuntimeEvents ||
		(source instanceof SQL && source.queryChunks.includes(tediRuntimeEvents))
	);
}

/** Real migrated SQLite behind the kernel runtime router; each array reads back its table. */
export function createKernelRuntimeDb(opts?: {
	grantRows?: KernelConversationGrantRow[];
	policyPackRows?: PolicyPackRow[];
}) {
	const controls: {
		approvalMirrorSelectError: Error | null;
		artifactSelectError: Error | null;
		childRuntimeSelectError: Error | null;
		kernelEventInsertError: Error | null;
		kernelRuntimeSelectError: Error | null;
		/** Fails the audit insert for this action. */
		auditInsertErrorAction: string | null;
	} = {
		approvalMirrorSelectError: null,
		artifactSelectError: null,
		childRuntimeSelectError: null,
		kernelEventInsertError: null,
		kernelRuntimeSelectError: null,
		auditInsertErrorAction: null,
	};
	const fixture = createApiSqliteFixture({
		onPrepare(query) {
			const reads = (table: string) =>
				/^\s*(with|select)\b/i.test(query) && query.includes(`"${table}"`);
			if (
				controls.kernelRuntimeSelectError &&
				(reads("kernel_runtime_events") || reads("kernel_runtime_runs"))
			)
				throw controls.kernelRuntimeSelectError;
			if (controls.childRuntimeSelectError && reads("tedi_runtime_events"))
				throw controls.childRuntimeSelectError;
			if (
				controls.approvalMirrorSelectError &&
				reads("kernel_home_approval_mirrors")
			)
				throw controls.approvalMirrorSelectError;
			if (controls.artifactSelectError && reads("tedi_artifacts"))
				throw controls.artifactSelectError;
			if (
				controls.kernelEventInsertError &&
				/^\s*insert into "kernel_runtime_events"/i.test(query)
			)
				throw controls.kernelEventInsertError;
		},
	});
	onTestFinished(() => fixture.sqlite.close());
	// Each suite mocks Work admission, so the admission-graph guards have no rows to match.
	for (const trigger of [
		"work_attempt_admission_insert_guard",
		"work_attempt_admission_update_guard",
		"work_items_admission_revision_insert_guard",
		"work_items_admission_revision_update_guard",
	])
		fixture.sqlite.exec(`drop trigger if exists "${trigger}"`);
	const rows = fixture.rows.bind(fixture);
	const runtimeSubmissionRows =
		rows<typeof runtimeSubmissions.$inferSelect>(runtimeSubmissions);
	const collections = {
		events: rows<KernelRuntimeEventRow>(kernelRuntimeEvents),
		runs: rows<KernelRuntimeRunRow>(kernelRuntimeRuns),
		grantRows: rows<KernelConversationGrantRow>(
			kernelConversationGrants,
			opts?.grantRows ?? [],
		),
		approvals: rows<TediApprovalRequestRow>(tediApprovalRequests),
		approvalExecutionReceipts: rows<
			typeof tediApprovalExecutionReceipts.$inferSelect
		>(tediApprovalExecutionReceipts),
		auditRows: rows<typeof auditEvents.$inferSelect>(auditEvents),
		runtimeEvents:
			rows<typeof tediRuntimeEvents.$inferSelect>(tediRuntimeEvents),
		artifacts: rows<typeof tediArtifacts.$inferSelect>(tediArtifacts),
		idempotencyMappings: rows<ChatDispatchIdempotencyRow>(
			chatDispatchIdempotency,
		),
		policyPackRows: rows<Record<string, unknown>>(
			policyPacks,
			(opts?.policyPackRows ?? []).map((row, index) => ({
				id: `policy-pack-${index + 1}`,
				name: `Policy pack ${index + 1}`,
				slug: `policy-pack-${index + 1}`,
				organizationId: ORG_ID,
				status: "active",
				...row,
			})),
		),
		// Empty this to model an organization where a request names no project.
		projectRows: rows<typeof projects.$inferSelect>(projects, [
			{
				id: PROJECT_ID,
				orgId: ORG_ID,
				key: "HOME",
				name: "Home",
				status: "active",
				createdAt: "2026-06-06T08:00:00.000Z",
			} as typeof projects.$inferSelect,
		]),
		workItemRows: rows<WorkItemRow>(workItems),
		workItemCommentRows: rows<WorkItemCommentRow>(workItemComments),
		workItemRelationRows: rows<WorkItemRelationRow>(workItemRelations),
		workAttemptRows: rows<WorkAttemptRow>(workAttempts),
		workEventRows: rows<WorkEventRow>(workEvents),
		harnessSubjectVersionRows: rows<HarnessSubjectVersionRow>(
			harnessSubjectVersions,
		),
		harnessSubjectTraceBundleRows: rows<HarnessSubjectTraceBundleRow>(
			harnessSubjectTraceBundles,
		),
		conversationIndexRows: rows<KernelConversationRow>(kernelConversations),
		tediRows: rows<TediRow>(tedis, [
			tedi("tedi-cpo", "CPO", "CPO", "cpo"),
			tedi("tedi-echo", "Echo", "Echo (Isolate)", "echo"),
			tedi("tedi-cto", "CTO", "CTO", "cto"),
			{
				...tedi(
					"tedi-cto-agent",
					"CTO Agent",
					"CTO Agent (Embodied)",
					"cto-agent",
				),
				repoConfig: { repoUrl: "https://github.com/acme/ops" },
			},
		]),
	};
	// Evidence is read and written only by the Work query mocks in each suite.
	const workEvidenceRows: Array<Record<string, any>> = [];
	const db = {
		...collections,
		workEvidenceRows,
		runtimeSubmissionRows,
		controls,
		/** Seed the admitted submission each named run opened before these suites start. */
		admitSubmissions(...runIds: string[]) {
			runtimeSubmissionRows.push(
				...runIds.map(
					(runId) =>
						({
							id: `sub:${runId}`,
							organizationId: ORG_ID,
							subjectKind: "kernel",
							subjectId: `kernel:${ORG_ID}`,
							sourceKind: "home",
							status: "admitted",
						}) as typeof runtimeSubmissions.$inferSelect,
				),
			);
		},
		/** Terminal submission rows, as settled by the router. */
		get submissionSettleCalls() {
			return runtimeSubmissionRows
				.filter((row) => ["settled", "failed", "canceled"].includes(row.status))
				.map((row) => ({ submissionId: row.id, outcome: row.status }));
		},
		/** Submissions whose durable abort intent the router stamped. */
		get submissionAbortStamps() {
			return runtimeSubmissionRows
				.filter((row) => row.abortRequestedAt)
				.map((row) => ({ submissionId: row.id }));
		},
		insert(table: SQLiteTable) {
			const builder = fixture.db.insert(table);
			if (table !== auditEvents) return builder;
			const values = builder.values.bind(builder);
			return Object.assign(builder, {
				values(value: { action?: string }) {
					if (value.action === controls.auditInsertErrorAction)
						throw new Error("audit unavailable");
					return values(value as never);
				},
			});
		},
	};
	return Object.setPrototypeOf(db, fixture.db) as typeof db &
		Omit<typeof fixture.db, keyof typeof db>;
}

function tedi(
	id: string,
	name: string,
	displayName: string,
	slug: string,
): TediRow {
	return {
		runtimeStatus: null,
		displayName,
		id,
		name,
		organizationId: ORG_ID,
		repoConfig: null,
		runtimeKind: "agent",
		slug,
	};
}

/** A database where the shared conversation index and grants are not migrated yet. */
export function createMissingKernelRuntimeTableDb() {
	const fixture = createApiSqliteFixture();
	onTestFinished(() => fixture.sqlite.close());
	fixture.sqlite.exec('drop table "kernel_conversations"');
	fixture.sqlite.exec('drop table "kernel_conversation_grants"');
	return fixture.db;
}

export function createContext(
	db: ReturnType<typeof createKernelRuntimeDb>,
	overrides?: { env?: Record<string, unknown>; userSub?: string },
): BaseContext {
	const waitUntilPromises: Promise<unknown>[] = [];
	return {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		authType: "apikey",
		db: db as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			...overrides?.env,
		} as CloudflareEnv,
		...(overrides?.userSub
			? { user: { sub: overrides.userSub } as BaseContext["user"] }
			: {}),
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/kernel-runtime"),
		waitUntil: (promise) => {
			waitUntilPromises.push(promise);
		},
		waitUntilPromises,
	} as BaseContext & { waitUntilPromises: Promise<unknown>[] };
}

export function createKernelRuntimeClient(context: BaseContext) {
	return createRouterClient(kernelRuntimeContractRouter, { context });
}

export function childRuntimeEvent(input: {
	approvalRequestId?: string | null;
	artifactId?: string | null;
	createdAt: string;
	delta?: string | null;
	id: string;
	kind: typeof tediRuntimeEvents.$inferSelect.kind;
	messageId?: string | null;
	payload?: Record<string, unknown> | null;
	runId: string;
	tediId: string;
	toolCallId?: string | null;
}): typeof tediRuntimeEvents.$inferSelect {
	return {
		artifactId: input.artifactId ?? null,
		approvalRequestId: input.approvalRequestId ?? null,
		conversationId: "agent:main:main",
		createdAt: input.createdAt,
		delta: input.delta ?? null,
		id: input.id,
		kind: input.kind,
		messageId: input.messageId ?? null,
		organizationId: ORG_ID,
		payload: input.payload ?? { status: "running" },
		runId: input.runId,
		runtimeBackend: "cloudflare-agents",
		runtimeExternalId: null,
		runtimeExternalUrl: null,
		runtimeMetadata: null,
		sequence: null,
		tediId: input.tediId,
		toolCallId: input.toolCallId ?? null,
	};
}

export function grantRow(input: {
	access: KernelConversationGrantRow["access"];
	conversationId: string;
	userId: string;
}): KernelConversationGrantRow {
	return {
		id: `grant:${input.conversationId}:${input.userId}`,
		organizationId: ORG_ID,
		conversationId: input.conversationId,
		granteeDescopeUserId: input.userId,
		access: input.access,
		createdByDescopeUserId: "owner-1",
		createdAt: "2026-06-06T08:00:00.000Z",
		updatedAt: "2026-06-06T08:00:00.000Z",
	};
}

export function planAssignmentSeed(input: {
	id: string;
	ownerTediId: string;
	ownerLabel: string;
}) {
	return {
		id: input.id,
		ownerTediId: input.ownerTediId,
		ownerLabel: input.ownerLabel,
		routeKind: "agent" as const,
		objective: `Own ${input.ownerLabel}'s slice of the request.`,
		expectedEvidence: [],
		risk: "medium" as const,
		confidence: 0.9,
		requiresApproval: true,
		required: true,
		status: "proposed" as const,
	};
}

/**
 * Seed a run row carrying a proposed Home plan with explicit inferred dependency
 * edges (the propose-time snapshot Step 3 persists), so approvePlanAssignments
 * runs the real Step 4/5 relation-materialization path against it.
 */
export function seedDependencyPlanRun(
	db: ReturnType<typeof createKernelRuntimeDb>,
	input: {
		runId: string;
		assignments: ReturnType<typeof planAssignmentSeed>[];
		dependencies: Array<{
			fromOwnerTediId: string;
			toOwnerTediId: string;
			reason: string;
		}>;
	},
) {
	db.runs.push(
		normalizeKernelRuntimeRunInsert({
			id: input.runId,
			organizationId: ORG_ID,
			conversationId: "home:test",
			status: "requires_approval",
			metadata: {
				homePlan: {
					id: `${input.runId}:plan`,
					status: "proposed",
					summary: "Seeded dependency plan",
					source: "kernelRuntime.plan.v1",
					createdAt: "2026-06-06T08:00:00.000Z",
					assignments: input.assignments,
					attentionRoutes: [],
					dependencies: input.dependencies,
				},
			},
		}),
	);
}

/** Seed a proposed two-owner Home plan (CPO and Echo) and return its assignments. */
export function seedTwoOwnerPlanRun(
	db: ReturnType<typeof createKernelRuntimeDb>,
	runId: string,
) {
	const assignments = [
		planAssignmentSeed({
			id: `${runId}:assignment:1:tedi-cpo`,
			ownerTediId: "tedi-cpo",
			ownerLabel: "CPO",
		}),
		planAssignmentSeed({
			id: `${runId}:assignment:2:tedi-echo`,
			ownerTediId: "tedi-echo",
			ownerLabel: "Echo (Isolate)",
		}),
	];
	seedDependencyPlanRun(db, { runId, assignments, dependencies: [] });
	return assignments;
}
