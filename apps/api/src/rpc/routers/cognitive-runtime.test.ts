import { createApiSqliteFixture } from "./__tests__/api-sqlite";
import { createRouterClient } from "@orpc/server";
import { TediRuntimeEventKindSchema } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import {
	decodeRuntimeEventCursor,
	RuntimeEventCursorSchema,
} from "@tedix/api-contract/schemas/cognitive-runtime-inputs";
import * as chatDispatch from "@tedix/db/queries/chat-dispatch";
import { getTediArtifactClaim } from "@tedix/db/queries/cognitive-runtime";
import {
	auditEvents,
	kernelRuntimeRuns,
	kernelWakeQueue,
	TEDI_RUNTIME_EVENT_KIND_VALUES,
	tediApprovalRequests,
	tediArtifacts,
	tediRuntimeEvents,
	tediSessionStates,
} from "@tedix/db/schema";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import * as runtimeSubmissionBridge from "../../kernel/runtime-submission-bridge";
import { ProvisioningHttpError } from "@tedix/provisioning";
import type { BaseContext } from "../orpc";
import { cognitiveRuntimeContractRouter } from "./cognitive-runtime";
import { buildInternalServiceBindingContext } from "./kernel/runtime-shared";
import { normalizeRuntimeEvent } from "./cognitive-runtime/runtime-event-normalize";
import {
	notifyKernelChildApprovalBlock,
	notifyKernelChildComplete,
} from "./cognitive-runtime/kernel-child-notifications";

const mocks = vi.hoisted(() => ({
	cancelRuntimeTurn: vi.fn(),
	enqueueRuntimeChatMessage: vi.fn(),
	getApprovalRequestById: vi.fn(),
	getGatewayStability: vi.fn(),
	getOsGadgetExecutionByRunId: vi.fn(),
	getAgentDiagnostics: vi.fn(),
	getTediById: vi.fn(),
	injectAgentMessage: vi.fn(),
	insertAuditEvent: vi.fn(),
	ensureActiveKernelHarnessVersion: vi.fn(),
	recordHarnessSubjectTraceBundle: vi.fn(),
	recordContribution: vi.fn(),
	requestSubmissionAbort: vi.fn(),
	resolveApprovalRequest: vi.fn(),
	settleRepoCommitApprovalIfNeeded: vi.fn(),
	stopRuntimeRun: vi.fn(),
	transcribeAudioAttachment: vi.fn(),
	updateTediRuntimeActivity: vi.fn(),
}));

vi.mock("@tedix/db/queries/artifact-policy/contributions", () => ({
	recordTediArtifactContributionReceipt: mocks.recordContribution,
	TediArtifactContributionReceiptConflictError: class extends Error {},
}));

vi.mock(
	"@tedix/db/queries/os-workspaces/executions",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@tedix/db/queries/os-workspaces/executions")
			>();
		return {
			...actual,
			getOsGadgetExecutionByRunId: mocks.getOsGadgetExecutionByRunId,
		};
	},
);

vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediById: mocks.getTediById,
	getTediByIdForOrganization: async (db: unknown, id: string, org: string) => {
		const tedi = await mocks.getTediById(db, id);
		return tedi?.organizationId === org ? tedi : undefined;
	},
}));
vi.mock("@tedix/db/queries/tedis", () => ({
	updateTediRuntimeActivity: mocks.updateTediRuntimeActivity,
}));

vi.mock("@tedix/db/queries/approval-reads", () => ({
	getApprovalRequestById: mocks.getApprovalRequestById,
}));
vi.mock("@tedix/db/queries/approvals", () => ({
	resolveApprovalRequest: mocks.resolveApprovalRequest,
}));

// Only the durable abort stamp is replaced (the fake db has no
// runtime_submissions table to CAS against); every other ledger helper stays
// real so the fail-soft admit/settle paths keep exercising their actual code.
vi.mock(
	"@tedix/db/queries/runtime-submissions/phase-transitions",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@tedix/db/queries/runtime-submissions/phase-transitions")
			>();
		return { ...actual, requestSubmissionAbort: mocks.requestSubmissionAbort };
	},
);

vi.mock("@tedix/db/queries/audit", () => ({
	insertAuditEvent: mocks.insertAuditEvent,
}));

vi.mock("@tedix/db/queries/harness-version/trace-bundles", () => ({
	recordHarnessSubjectTraceBundle: mocks.recordHarnessSubjectTraceBundle,
}));

vi.mock("../../services/harness-persistence", () => ({
	ensureActiveKernelHarnessVersion: mocks.ensureActiveKernelHarnessVersion,
}));

vi.mock("./kernel/repo-commit-approval-settle", () => ({
	settleRepoCommitApprovalIfNeeded: mocks.settleRepoCommitApprovalIfNeeded,
}));

// Observe the shared settle hook while keeping its real behavior.
const settleSpy = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("./kernel/write-approval-settlement", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("./kernel/write-approval-settlement")>();
	return {
		...actual,
		settleHomeToolWriteApproval: (
			...args: Parameters<typeof actual.settleHomeToolWriteApproval>
		) => {
			settleSpy.calls.push(args);
			return actual.settleHomeToolWriteApproval(...args);
		},
	};
});

vi.mock("@tedix/provisioning", () => ({
	buildProvisioningConfig: (
		baseUrl: string,
		env: Record<string, unknown>,
		service: unknown,
	) => ({
		baseUrl,
		env,
		service,
	}),
	ProvisioningHttpError: class ProvisioningHttpError extends Error {
		status: number;
		body: string;
		timedOut: boolean;
		constructor(message: string, status: number, body = "", timedOut = false) {
			super(message);
			this.name = "ProvisioningHttpError";
			this.status = status;
			this.body = body;
			this.timedOut = timedOut;
		}
	},
	cancelRuntimeTurn: mocks.cancelRuntimeTurn,
	enqueueRuntimeChatMessage: mocks.enqueueRuntimeChatMessage,
	getGatewayStability: mocks.getGatewayStability,
	getAgentDiagnostics: mocks.getAgentDiagnostics,
	injectAgentMessage: mocks.injectAgentMessage,
	stopRuntimeRun: mocks.stopRuntimeRun,
}));

// ASYNC VOICE NOTES: the isolate branch transcribes audio in Worker-land before
// dispatch. Stub the STT helper so the handler test is deterministic; the helper
// itself is unit-tested in ../../lib/voice-stt.test.ts.
vi.mock("@tedix/voice/stt", async () => {
	const actual =
		await vi.importActual<typeof import("@tedix/voice/stt")>(
			"@tedix/voice/stt",
		);
	return {
		...actual,
		transcribeAudioAttachment: mocks.transcribeAudioAttachment,
	};
});

const ORG_ID = "org-1";
const TEDI_ID = "tedi-1";

it("keeps API-contract and DB runtime event kind enums aligned", () => {
	for (const kind of TEDI_RUNTIME_EVENT_KIND_VALUES) {
		expect(TediRuntimeEventKindSchema.parse(kind)).toBe(kind);
	}
});

type RuntimeEventRow = typeof tediRuntimeEvents.$inferSelect;
type RuntimeEventInsert = typeof tediRuntimeEvents.$inferInsert;
type ArtifactRow = typeof tediArtifacts.$inferSelect;
type SessionStateRow = typeof tediSessionStates.$inferSelect;

function normalizeRuntimeEventInsert(
	input: RuntimeEventInsert,
): RuntimeEventRow {
	return {
		id: input.id,
		organizationId: input.organizationId,
		tediId: input.tediId,
		kind: input.kind,
		conversationId: input.conversationId ?? null,
		runId: input.runId ?? null,
		messageId: input.messageId ?? null,
		toolCallId: input.toolCallId ?? null,
		approvalRequestId: input.approvalRequestId ?? null,
		artifactId: input.artifactId ?? null,
		sequence: input.sequence ?? null,
		delta: input.delta ?? null,
		payload: input.payload ?? null,
		runtimeBackend: input.runtimeBackend,
		runtimeExternalId: input.runtimeExternalId ?? null,
		runtimeExternalUrl: input.runtimeExternalUrl ?? null,
		runtimeMetadata: input.runtimeMetadata ?? null,
		createdAt: input.createdAt ?? "2026-05-25T08:00:00.000Z",
	};
}

function createRuntimeDb() {
	const fixture = createApiSqliteFixture();
	return Object.assign(fixture.db, {
		events: fixture.rows<RuntimeEventRow>(tediRuntimeEvents),
		artifacts: fixture.rows<ArtifactRow>(tediArtifacts),
		sessionStates: fixture.rows<SessionStateRow>(tediSessionStates),
	});
}

function createContext(db: ReturnType<typeof createRuntimeDb>): BaseContext {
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
			DB: db.$client,
			API_URL: "https://api.tedix.test",
			ENVIRONMENT: "test",
			TEDI_DEV_BASE_URL: "https://runtime.tedix.test",
			TEDI_R2_BUCKET_NAME: "test-tedi-artifacts",
			TEDIX_BILLING_SETTLEMENT_MODE: "external",
		} as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/cognitive-runtime"),
		waitUntil: (promise) => {
			waitUntilPromises.push(promise);
		},
		waitUntilPromises,
	} as BaseContext & { waitUntilPromises: Promise<unknown>[] };
}

function createRuntimeClient(context: BaseContext) {
	return createRouterClient(cognitiveRuntimeContractRouter, { context });
}

function mockTedi(overrides: Record<string, unknown> = {}) {
	mocks.getTediById.mockResolvedValue({
		id: TEDI_ID,
		organizationId: ORG_ID,
		slug: "alpha",
		status: "active",
		runtimeKind: "agent",
		runtimeState: "active",
		runtimeStatus: null,
		lastActivityAt: null,
		lastHeartbeatAt: null,
		lastSeenAt: null,
		...overrides,
	});
}

function mockPendingApproval(overrides: Record<string, unknown> = {}) {
	mocks.getApprovalRequestById.mockResolvedValue({
		id: "approval-1",
		tediId: TEDI_ID,
		orgId: ORG_ID,
		status: "pending",
		expiresAt: "2999-01-01T00:00:00.000Z",
		...overrides,
	});
}

function trustedRuntimeContext(
	db: ReturnType<typeof createRuntimeDb>,
	scope: "tedis:read" | "tedis:write",
) {
	const context = createContext(db);
	context.authType = "service-binding";
	context.tediId = TEDI_ID;
	context.tediScopes = [scope];
	context.headers = new Headers({
		"X-Tedix-Caller": "brain-bridge",
		"X-Tedix-Caller-Source": "http-platform-client",
		"X-Tedix-Tedi-Id": TEDI_ID,
	});
	return context;
}

function sourceDerivedContext(
	db: ReturnType<typeof createRuntimeDb>,
	resourceAccessEnvelope: string,
	bucket?: Record<string, unknown>,
) {
	const context = createContext(db);
	context.headers = new Headers({
		"X-Service-Binding": "true",
		"X-Tedix-Skill-Run-Id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		"X-Tedix-Tedi-Scopes": "tedis:write",
	});
	mocks.getOsGadgetExecutionByRunId.mockResolvedValue({
		id: "execution-source",
		resourceAccessEnvelope,
	});
	if (bucket)
		(
			context.env as CloudflareEnv & { TEDI_R2_BUCKET: unknown }
		).TEDI_R2_BUCKET = bucket;
	return context;
}

type RuntimeClient = ReturnType<typeof createRuntimeClient>;
type RunRef = { conversationId?: string; runId: string };
const AGENTS_RUNTIME = { backend: "cloudflare-agents" as const };

// A string frame gets the next sequence; a tuple pins it, as replayed ledgers do.
async function recordDeltas(
	client: RuntimeClient,
	run: RunRef,
	frames: ReadonlyArray<string | readonly [number, string]>,
	startAt = "2026-05-25T08:00:00.000Z",
) {
	for (const [index, frame] of frames.entries()) {
		const [sequence, delta] =
			typeof frame === "string" ? [index + 1, frame] : frame;
		await client.recordEvent({
			tediId: TEDI_ID,
			kind: "message.delta",
			...run,
			messageId: `assistant:${run.runId}`,
			sequence,
			delta,
			payload: { role: "assistant" },
			runtime: AGENTS_RUNTIME,
			createdAt: new Date(Date.parse(startAt) + index * 1000).toISOString(),
		});
	}
}

async function completeRun(
	client: RuntimeClient,
	run: RunRef,
	createdAt: string,
) {
	await client.recordEvent({
		tediId: TEDI_ID,
		kind: "run.completed",
		...run,
		payload: { status: "completed" },
		runtime: AGENTS_RUNTIME,
		createdAt,
	});
}

describe("cognitive runtime router invariants", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
		mocks.insertAuditEvent.mockReset();
		mocks.getApprovalRequestById.mockReset();
		mocks.getGatewayStability.mockReset();
		mocks.getAgentDiagnostics.mockReset();
		mocks.resolveApprovalRequest.mockReset();
		mocks.settleRepoCommitApprovalIfNeeded.mockReset();
		mocks.settleRepoCommitApprovalIfNeeded.mockResolvedValue(false);
		mocks.ensureActiveKernelHarnessVersion.mockResolvedValue({
			bumped: false,
			version: {
				id: "kernel-harness-v1",
				subjectKind: "kernel",
				subjectId: `kernel:${ORG_ID}`,
				orgId: ORG_ID,
				runtimeKind: "kernel",
				components: { workstation_egress: "runtime-event-v1" },
				version: "1",
				createdAt: "2026-05-25T08:00:00.000Z",
				updatedAt: "2026-05-25T08:00:00.000Z",
				promotionStatus: "active",
				promotedAt: null,
				evaluatedAt: null,
				evaluationSummary: null,
				traceSafetyPolicyId: null,
				metadata: null,
			},
		});
		mocks.recordHarnessSubjectTraceBundle.mockResolvedValue(undefined);
		mocks.requestSubmissionAbort.mockResolvedValue({
			requested: true,
			submission: undefined,
		});
		mockTedi();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("rejects customer unified service-binding calls for cross-org tedi runtime status", async () => {
		const db = createRuntimeDb();
		const context = createContext(db);
		context.apiKey = undefined;
		context.authType = undefined;
		context.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Tedi-Scopes": "tedis:read",
			"X-Tedix-Mcp-App-Slug": "acme-unified",
			"X-Tedix-Org-Id": ORG_ID,
		});
		mockTedi({ organizationId: "org-acme", runtimeKind: "agent" });
		const client = createRuntimeClient(context);

		await expect(client.getStatus({ tediId: TEDI_ID })).rejects.toThrow(
			/Access denied to this tedi/,
		);
	});

	it("returns CONFLICT when the runtime stability route is unconfigured", async () => {
		mockTedi({ slug: null });
		const client = createRuntimeClient(createContext(createRuntimeDb()));

		await expect(
			client.getStability({ tediId: TEDI_ID }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Tedi runtime route is not configured",
		});
		expect(mocks.getAgentDiagnostics).not.toHaveBeenCalled();
	});

	it("returns BAD_GATEWAY when the runtime stability probe fails", async () => {
		mocks.getAgentDiagnostics.mockRejectedValueOnce(
			new ProvisioningHttpError("Diagnostics unavailable", 503),
		);
		const client = createRuntimeClient(createContext(createRuntimeDb()));

		await expect(
			client.getStability({ tediId: TEDI_ID }),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Runtime stability probe failed: Diagnostics unavailable",
		});
	});

	it("records runtime events idempotently and lists normalized ledger rows", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const input = {
			tediId: TEDI_ID,
			kind: "message.completed" as const,
			conversationId: "agent:main:qa",
			runId: "run-1",
			messageId: "message-1",
			payload: { role: "assistant", content: "Done" },
			runtime: {
				backend: "custom" as const,
				externalId: "external-run-1",
				metadata: { source: "test" },
			},
			createdAt: "2026-05-25T08:00:00.000Z",
		};

		const first = await client.recordEvent(input);
		const second = await client.recordEvent(input);
		const listed = await client.listEvents({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			limit: 10,
		});

		expect(second.event.id).toBe(first.event.id);
		expect(mocks.updateTediRuntimeActivity).toHaveBeenCalledTimes(1);
		expect(mocks.updateTediRuntimeActivity).toHaveBeenCalledWith(
			expect.anything(),
			TEDI_ID,
			"2026-05-25T08:00:00.000Z",
			{ heartbeat: false },
		);
		expect(listed.events).toHaveLength(1);
		expect(listed.events[0]).toMatchObject({
			id: first.event.id,
			tediId: TEDI_ID,
			kind: "message.completed",
			conversationId: "agent:main:qa",
			runId: "run-1",
			messageId: "message-1",
			payload: { role: "assistant", content: "Done" },
			runtime: {
				backend: "custom",
				externalId: "external-run-1",
				metadata: { source: "test" },
			},
			createdAt: "2026-05-25T08:00:00.000Z",
		});
	});

	it("returns CONFLICT when another organization holds the runtime event ID", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const id = "taken-runtime-event-id";
		await db.insert(tediRuntimeEvents).values({
			id,
			organizationId: "org-other",
			tediId: "tedi-other",
			kind: "message.delta",
			runtimeBackend: "custom",
			createdAt: "2026-05-25T08:00:00.000Z",
		});

		await expect(
			client.recordEvent({ id, tediId: TEDI_ID, kind: "message.delta" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"Runtime event insert was ignored and no existing event was found",
		});
	});

	it("emits an opaque event cursor and rejects malformed cursors", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		for (const id of ["message-a", "message-b"]) {
			await client.recordEvent({
				tediId: TEDI_ID,
				kind: "message.completed",
				conversationId: "agent:main:cursor",
				messageId: id,
				createdAt: "2026-05-25T08:00:00.000Z",
			});
		}

		const first = await client.listEvents({ tediId: TEDI_ID, limit: 1 });
		expect(first.nextBefore).toBeTruthy();
		expect(decodeRuntimeEventCursor(first.nextBefore!)).toMatchObject({
			createdAt: "2026-05-25T08:00:00.000Z",
		});
		await expect(
			client.listEvents({ tediId: TEDI_ID, before: "not-a-cursor" }),
		).rejects.toThrow();
		expect(RuntimeEventCursorSchema.safeParse("A".repeat(4_097)).success).toBe(
			false,
		);
		// `_w` is valid base64url for one invalid UTF-8 byte; fatal decoding must
		// reject it rather than replacing the byte and accepting a changed value.
		expect(RuntimeEventCursorSchema.safeParse("_w").success).toBe(false);
		expect(RuntimeEventCursorSchema.safeParse("abcd=").success).toBe(false);
	});

	it("pages artifacts, approvals, conversations and transcripts across tied timestamps", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const createdAt = "2026-05-25T08:00:00.000Z";
		const ids = ["a", "e", "c", "b", "d"];
		const conversationId = "agent:main:transcript";
		await db.insert(tediArtifacts).values(
			ids.map((id) => ({
				id,
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "document" as const,
				name: id,
				createdAt: "2026-05-25 08:00:00",
			})),
		);
		await db.insert(tediApprovalRequests).values(
			ids.map((id) => ({
				id,
				orgId: ORG_ID,
				tediId: TEDI_ID,
				actionType: "test",
				description: id,
				payload: {},
				createdAt,
				expiresAt: "2026-05-26T08:00:00.000Z",
			})),
		);
		const event = {
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			runtimeBackend: "custom",
			createdAt,
		} as const;
		for (const id of ids) {
			db.events.push(
				normalizeRuntimeEventInsert({
					...event,
					id: `session-${id}`,
					conversationId: `agent:main:session-${id}`,
					kind: "message.received",
				}),
				normalizeRuntimeEventInsert({
					...event,
					id,
					conversationId,
					kind: "message.received",
				}),
			);
		}
		db.events.push(
			normalizeRuntimeEventInsert({
				...event,
				id: "earlier-event-for-session-e",
				conversationId: "agent:main:session-e",
				kind: "message.received",
			}),
		);

		const input = { tediId: TEDI_ID, limit: 2 };
		async function pageIds<
			T extends { id: string },
			P extends { nextCursor: string | null },
		>(
			read: (cursor: string | undefined) => Promise<P>,
			items: (page: P) => T[],
		) {
			let cursor: string | undefined;
			const collected: string[] = [];
			for (let index = 0; index < 3; index++) {
				const page = await read(cursor);
				collected.push(...items(page).map(({ id }) => id));
				cursor = page.nextCursor ?? undefined;
				if (!cursor) break;
			}
			expect(cursor).toBeUndefined();
			return collected;
		}

		const descending = ["e", "d", "c", "b", "a"];
		expect(
			await pageIds(
				(cursor) => client.listArtifacts({ ...input, cursor }),
				(page) => page.artifacts,
			),
		).toEqual(descending);
		expect(
			await pageIds(
				(cursor) => client.listApprovals({ ...input, cursor }),
				(page) => page.approvals,
			),
		).toEqual(descending);
		expect(
			await pageIds(
				(cursor) =>
					client.listConversations({ ...input, cursor, search: "session-" }),
				(page) => page.conversations,
			),
		).toEqual(descending.map((id) => `agent:main:session-${id}`));
		expect(
			await pageIds(
				(cursor) => client.readMessages({ ...input, cursor, conversationId }),
				(page) => page.messages,
			),
		).toEqual(["d", "e", "b", "c", "a"]);
	});

	it("binds workstation egress evidence to its tenant, run and source event", async () => {
		const db = createRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const client = createRuntimeClient(context);

		const result = await client.recordEvent({
			tediId: TEDI_ID,
			kind: "workstation.egress.deny",
			conversationId: "agent:main:qa",
			runId: "kernel-run-egress",
			payload: {
				decision: "deny",
				host: "app.tedix.dev",
				kernelRunId: "kernel-run-egress",
				leaseId: "lease-1",
				profileId: "general",
				reason: "internal_service",
				traceBundleId: "trace-bundle-live",
				traceId: "trace-live",
				workItemId: "work-item-1",
				workstationId: "workstation-1",
			},
			runtime: {
				backend: "custom",
				externalId: "workstation-1",
				metadata: {
					adapter: "cloudflare-sandbox-workstation",
					kernelRunId: "kernel-run-egress",
					profileId: "general",
					traceBundleId: "trace-bundle-live",
					traceId: "trace-live",
					workstationId: "workstation-1",
				},
			},
			createdAt: "2026-05-25T08:02:00.000Z",
		});
		await Promise.all(context.waitUntilPromises);

		expect(mocks.recordHarnessSubjectTraceBundle).toHaveBeenCalledOnce();
		expect(
			mocks.recordHarnessSubjectTraceBundle.mock.calls[0]?.[1],
		).toMatchObject({
			orgId: ORG_ID,
			subjectId: `kernel:${ORG_ID}`,
			runId: "kernel-run-egress",
			eventIds: [result.event.id],
			metadata: {
				delegatedTediId: TEDI_ID,
				decision: "deny",
				egressEventIds: [result.event.id],
			},
		});
	});

	it("blocks expired approval resolution before updating the approval row", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		mockPendingApproval({ expiresAt: "2000-01-01T00:00:00.000Z" });

		await expect(
			client.approve({
				tediId: TEDI_ID,
				approvalRequestId: "approval-1",
				approved: true,
			}),
		).rejects.toThrow(/timeout policy defaulted to deny/);

		expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
		expect(db.events).toHaveLength(0);
	});

	it("records an approval.resolved event only after the approval row latch succeeds", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		mockPendingApproval({ id: "approval-2" });
		mocks.resolveApprovalRequest.mockResolvedValue({
			id: "approval-2",
			tediId: TEDI_ID,
			actionType: "workstation.attach",
		});

		const result = await client.approve({
			tediId: TEDI_ID,
			approvalRequestId: "approval-2",
			approved: true,
			resolution: "approved by test",
		});

		expect(mocks.resolveApprovalRequest).toHaveBeenCalledWith(
			expect.anything(),
			"approval-2",
			expect.objectContaining({
				status: "approved",
				resolution: "approved by test",
			}),
		);
		expect(result.event).toMatchObject({
			kind: "approval.resolved",
			approvalRequestId: "approval-2",
			payload: { status: "approved", approved: true },
		});
		expect(db.events).toHaveLength(1);
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				actorId: "api-key-1",
				action: "approval.approved",
				resourceId: "approval-2",
			}),
		);
	});

	it("returns CONFLICT when another decision resolves the approval first", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		mockPendingApproval();
		mocks.resolveApprovalRequest.mockResolvedValue(undefined);

		await expect(
			client.approve({
				tediId: TEDI_ID,
				approvalRequestId: "approval-1",
				approved: true,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		expect(mocks.resolveApprovalRequest).toHaveBeenCalledOnce();
		expect(db.events).toHaveLength(0);
		expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
	});

	it.each([
		["another tedi", { tediId: "tedi-other", orgId: ORG_ID }],
		["another organization", { tediId: TEDI_ID, orgId: "org-other" }],
	])(
		"refuses to resolve an approval that belongs to %s",
		async (_label, owner) => {
			const client = createRuntimeClient(createContext(createRuntimeDb()));
			mockPendingApproval(owner);

			await expect(
				client.approve({
					tediId: TEDI_ID,
					approvalRequestId: "approval-1",
					approved: true,
				}),
			).rejects.toThrow(/Approval request not found/);
			expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
			expect(mocks.settleRepoCommitApprovalIfNeeded).not.toHaveBeenCalled();
		},
	);

	it("refuses a tedi approving its own runtime approval", async () => {
		// A tedi calling through the MCP edge: trusted binding carrying its
		// own tedi id and runtime scopes.
		const client = createRuntimeClient({
			...createContext(createRuntimeDb()),
			apiKey: undefined,
			authType: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": ORG_ID,
				"X-Tedix-Tedi-Id": TEDI_ID,
				// Even a tedi holding the decision scope cannot approve itself.
				"X-Tedix-Tedi-Scopes": "tedis:read tedis:write mcp:memory.admin",
			}),
		} as unknown as BaseContext);
		mockPendingApproval();

		await expect(
			client.approve({
				tediId: TEDI_ID,
				approvalRequestId: "approval-1",
				approved: true,
			}),
		).rejects.toThrow(/Tedis cannot resolve runtime approvals/);
		expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
		expect(mocks.settleRepoCommitApprovalIfNeeded).not.toHaveBeenCalled();
	});

	it("requires the approval-decision gate, not tedi write access", async () => {
		const base = createContext(createRuntimeDb());
		const client = createRuntimeClient({
			...base,
			apiKey: { ...base.apiKey!, scopes: ["tedis:read", "tedis:write"] },
		} as BaseContext);
		mockPendingApproval();

		await expect(
			client.approve({
				tediId: TEDI_ID,
				approvalRequestId: "approval-1",
				approved: true,
			}),
		).rejects.toThrow(/mcp:memory.admin/);
		expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
	});

	it("settles a Home write approval through the shared settle hook", async () => {
		const context = createContext(createRuntimeDb());
		const client = createRuntimeClient(context);
		settleSpy.calls.length = 0;
		const payload = {
			kind: "home_tool_write",
			appSlug: "globex-tedix",
			toolName: "globex__create_invoice",
			args: { amount: 1 },
			organizationId: ORG_ID,
			homeRunId: "home-run-1",
			conversationId: "home:write",
			initiatedByUserId: null,
		};
		mockPendingApproval({ payload });
		const resolved = {
			id: "approval-1",
			tediId: TEDI_ID,
			orgId: ORG_ID,
			actionType: "home.tool_write",
			payload,
			status: "rejected",
		};
		mocks.resolveApprovalRequest.mockResolvedValue(resolved);

		await client.approve({
			tediId: TEDI_ID,
			approvalRequestId: "approval-1",
			approved: false,
		});

		expect(settleSpy.calls).toEqual([
			[context, { approval: resolved, status: "rejected" }],
		]);
	});

	it("points durable Code Mode approvals at the Home approval route", async () => {
		const client = createRuntimeClient(createContext(createRuntimeDb()));
		mockPendingApproval({
			payload: {
				kind: "codemode_execute_write",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				conversationId: "agent:main:code",
				sessionKey: "session-1",
				executionId: "execution-1",
				codeHash: "sha256:abc",
				riskTier: "high",
				executionMode: "durable_call",
				homeRunId: "home-run-1",
				childRunId: "child-run-1",
				pendingSeq: 0,
				connector: "github",
				method: "create_issue",
			},
		});

		await expect(
			client.approve({
				tediId: TEDI_ID,
				approvalRequestId: "approval-1",
				approved: true,
			}),
		).rejects.toThrow(/kernelRuntime\.respondApproval/);
		expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
	});

	it.each([
		[
			"cumulative frames ending in an empty frame",
			[
				"The ",
				"The cognitive ",
				"The cognitive runtime ",
				"The cognitive runtime ledger ",
				"The cognitive runtime ledger is OK.",
				"",
			],
			"The cognitive runtime ledger is OK.",
		],
		[
			// Replay of the f5048ecf production ledger: re-emitted sequences and
			// a final short fragment that a last-frame picker would keep.
			"mixed cumulative and chunk fragments (regression: f5048ecf)",
			[
				[1, "L"],
				[2, "LIVE"],
				[3, "LIVE_"],
				[4, "LIVE_SMOKE"],
				[5, "LIVE_SMOKE_OK"],
				[6, "LIVE_SMOKE_OK mpl"],
				[7, "LIVE_SMOKE_OK mpl7"],
				[7, "LIVE_SMOKE_OK mpl7"],
				[8, "LIVE_SMOKE_OK mpl7kt"],
				[8, "_SMOKE_OK mpl7kt"],
				[8, "LIVE_SMOKE_OK mpl7kt"],
				[9, "LIVE_SMOKE_OK mpl7kt8"],
				[10, "LIVE_SMOKE_OK mpl7kt8l"],
				[10, "LIVE_SMOKE_OK mpl7kt8l"],
				[11, "8l"],
			],
			"LIVE_SMOKE_OK mpl7kt8l",
		],
		[
			// Each turn restarts cumulative from "": raw concat would duplicate
			// text and longest-frame would lose the first turn.
			"two cumulative turns in one run",
			["Hi —", "Hi — there.", "Hi —", "Hi — again."],
			"Hi — there.\n\nHi — again.",
		],
		[
			"chunked frames",
			["LOCAL", "_CTO", "_CANONICAL", "_1780348002648", " ok"],
			"LOCAL_CTO_CANONICAL_1780348002648 ok",
		],
	] as const)(
		"promotes the full assistant message from %s on run completion",
		async (_label, frames, expected) => {
			const db = createRuntimeDb();
			const client = createRuntimeClient(createContext(db));
			const run = { conversationId: "agent:main:qa", runId: "run-promote" };

			await recordDeltas(client, run, frames);
			await completeRun(client, run, "2026-05-25T08:01:00.000Z");

			expect(
				db.events.filter((event) => event.kind === "message.completed"),
			).toEqual([
				expect.objectContaining({
					messageId: "assistant:run-promote",
					payload: expect.objectContaining({
						role: "assistant",
						content: expected,
					}),
				}),
			]);
		},
	);

	it.each([1_001, 2_001])(
		"bounds completion recovery for a run with %i deltas",
		async (count) => {
			const db = createRuntimeDb();
			const client = createRuntimeClient(createContext(db));
			const run = { conversationId: "agent:main:qa", runId: "run-long-stream" };
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const chunks = Array.from(
				{ length: count },
				(_, index) => `token-${String(index).padStart(4, "0")} `,
			);
			db.events.push(
				...chunks.map((delta, index) =>
					normalizeRuntimeEventInsert({
						id: `delta-${delta}`,
						organizationId: ORG_ID,
						tediId: TEDI_ID,
						kind: "message.delta",
						...run,
						messageId: "assistant:run-long-stream",
						delta,
						runtimeBackend: AGENTS_RUNTIME.backend,
						createdAt: new Date(
							Date.parse("2026-05-25T08:00:00.000Z") + Math.floor(index / 10),
						).toISOString(),
					}),
				),
			);

			await completeRun(client, run, "2026-05-25T08:01:00.000Z");

			expect(db.events.some((event) => event.kind === "run.completed")).toBe(
				true,
			);
			const completed = db.events.find(
				(event) => event.kind === "message.completed",
			);
			if (count === 1_001) {
				expect(completed?.payload).toMatchObject({
					content: chunks.join(""),
					deltaCount: count,
				});
				return;
			}
			expect(completed).toBeUndefined();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("skipped completed message promotion"),
				{ runId: run.runId, tediId: TEDI_ID, deltaCount: 2_000 },
			);
		},
	);

	it("assembles chunked deltas into a pending message while streaming", async () => {
		const client = createRuntimeClient(createContext(createRuntimeDb()));
		const run = { conversationId: "agent:main:qa", runId: "run-streaming" };
		await recordDeltas(client, run, ["LOCAL", "_CTO", " ok"]);

		const messages = await client.readMessages({
			tediId: TEDI_ID,
			conversationId: run.conversationId,
		});
		expect(messages.messages).toEqual([
			expect.objectContaining({
				id: "assistant:run-streaming",
				status: "pending",
				content: "LOCAL_CTO ok",
				startedAt: "2026-05-25T08:00:00.000Z",
			}),
		]);
	});

	it("repairs an early completed assistant message when deltas keep arriving after run completion", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const run = {
			conversationId: "agent:main:late-deltas",
			runId: "run-late-deltas",
		};
		const read = () =>
			client.readMessages({
				tediId: TEDI_ID,
				conversationId: run.conversationId,
			});

		await recordDeltas(client, run, ["ce"]);
		await completeRun(client, run, "2026-05-25T08:00:30.000Z");
		expect((await read()).messages).toEqual([
			expect.objectContaining({ content: "ce", status: "completed" }),
		]);

		await recordDeltas(
			client,
			run,
			[
				[2, "o-confirm-"],
				[3, "1781378276753"],
			],
			"2026-05-25T08:01:00.000Z",
		);

		expect((await read()).messages).toEqual([
			expect.objectContaining({
				content: "ceo-confirm-1781378276753",
				status: "completed",
				metadata: expect.objectContaining({
					assemblyMode: "chunked",
					deltaCount: 3,
					repairedCompletedEventId: expect.any(String),
				}),
			}),
		]);
		expect(
			db.events.filter((event) => event.kind === "message.completed"),
		).toHaveLength(1);
	});

	it("promotes nested full runtime message text when delta text is only a short token", async () => {
		const client = createRuntimeClient(createContext(createRuntimeDb()));
		const run = {
			conversationId: "agent:main:short-token",
			runId: "run-short-token",
		};

		await client.recordEvent({
			tediId: TEDI_ID,
			kind: "message.delta",
			...run,
			messageId: "assistant:run-short-token",
			sequence: 1,
			delta: "gateway",
			payload: {
				role: "assistant",
				text: "gateway",
				data: {
					message: {
						content: "gateway-event-builder-live-1781378888862",
						role: "assistant",
					},
				},
			},
			runtime: AGENTS_RUNTIME,
			createdAt: "2026-06-13T19:17:58.000Z",
		});
		await completeRun(client, run, "2026-06-13T19:17:59.000Z");

		const messages = await client.readMessages({
			tediId: TEDI_ID,
			conversationId: run.conversationId,
		});
		expect(messages.messages).toEqual([
			expect.objectContaining({
				content: "gateway-event-builder-live-1781378888862",
				status: "completed",
			}),
		]);
	});

	it("preserves a failed message outcome and run binding", async () => {
		const client = createRuntimeClient(createContext(createRuntimeDb()));
		await client.recordEvent({
			tediId: TEDI_ID,
			kind: "message.completed",
			conversationId: "agent:main:outcome",
			runId: "owned-run",
			payload: {
				role: "assistant",
				content: "Opaque answer or system notice",
				status: "failed",
				error: "typed terminal failure",
			},
			runtime: AGENTS_RUNTIME,
			createdAt: "2026-06-13T19:18:59.000Z",
		});
		const result = await client.readMessages({
			tediId: TEDI_ID,
			conversationId: "agent:main:outcome",
		});
		expect(result.messages).toEqual([
			expect.objectContaining({
				runId: "owned-run",
				status: "failed",
				metadata: expect.objectContaining({ status: "failed" }),
			}),
		]);
	});

	it("reads lowercase runtime agent session rows from mixed-case agent session input", async () => {
		const client = createRuntimeClient(createContext(createRuntimeDb()));
		const stored = "agent:main:gatewayeventbuilder1781378974964";
		const requested = "agent:MAIN:GATEWAYEVENTBUILDER1781378974964";

		await client.recordEvent({
			tediId: TEDI_ID,
			kind: "message.completed",
			conversationId: stored,
			runId: "run-normalized-session",
			messageId: "assistant:run-normalized-session",
			payload: { role: "assistant", content: "GATEWAYEVENTBUILDER" },
			runtime: AGENTS_RUNTIME,
			createdAt: "2026-06-13T19:18:59.000Z",
		});

		const messages = await client.readMessages({
			tediId: TEDI_ID,
			conversationId: requested,
		});
		expect(messages.messages).toEqual([
			expect.objectContaining({
				content: "GATEWAYEVENTBUILDER",
				conversationId: stored,
			}),
		]);
		const events = await client.listEvents({
			tediId: TEDI_ID,
			conversationId: requested,
		});
		expect(events.events).toEqual([
			expect.objectContaining({
				conversationId: stored,
				kind: "message.completed",
			}),
		]);
	});

	it("resolves the conversation when resident completion events only carry a run id", async () => {
		const client = createRuntimeClient(createContext(createRuntimeDb()));

		await client.recordEvent({
			tediId: TEDI_ID,
			kind: "run.started",
			conversationId: "agent:main:qa",
			runId: "run-resident",
			payload: { status: "started" },
			runtime: AGENTS_RUNTIME,
			createdAt: "2026-05-24T08:00:00.000Z",
		});
		await recordDeltas(client, { runId: "run-resident" }, [
			"Resident-only final content",
		]);
		await completeRun(
			client,
			{ runId: "run-resident" },
			"2026-05-25T08:00:03.000Z",
		);

		const events = await client.listEvents({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
		});
		expect(events.events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					conversationId: "agent:main:qa",
					kind: "message.completed",
					runId: "run-resident",
					payload: expect.objectContaining({
						content: "Resident-only final content",
					}),
				}),
			]),
		);
	});

	it("dedups a promoted message.completed when a real one already exists for the same runId", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const run = { conversationId: "agent:main:qa", runId: "run-dup" };

		// The resident agent-event subscription already wrote the terminal frame.
		await db.insert(tediRuntimeEvents).values({
			id: "real-message-completed",
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			kind: "message.completed",
			...run,
			messageId: "real-message-id",
			payload: { role: "assistant", content: "Real terminal frame" },
			runtimeBackend: "cloudflare-agents",
			createdAt: "2026-05-25T07:59:59.000Z",
		});

		// Neither the run.completed promoter nor a second emitter with another
		// messageId may add a second terminal row for the run.
		await recordDeltas(client, run, ["Promoted from delta"]);
		await completeRun(client, run, "2026-05-25T08:00:07.000Z");
		const repeat = await client.recordEvent({
			tediId: TEDI_ID,
			kind: "message.completed",
			...run,
			messageId: "alternate-message-id",
			payload: {
				role: "assistant",
				content: "Duplicate from a second emitter",
			},
			runtime: AGENTS_RUNTIME,
			createdAt: "2026-05-25T08:00:08.000Z",
		});

		const completed = db.events.filter(
			(row) => row.kind === "message.completed" && row.runId === "run-dup",
		);
		expect(completed.map((row) => row.id)).toEqual(["real-message-completed"]);
		expect(repeat.event.id).toBe("real-message-completed");
	});

	it("dedups run lifecycle events from parallel writers with different ids", async () => {
		// API enqueue pre-recording, the resident tedix-context plugin and the
		// Tedix OS gateway mirror each post the same lifecycle event under their
		// own id shape. The single insert boundary keeps the first writer's row.
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const run = {
			conversationId: "agent:main:main",
			runId: "run-dup-lifecycle",
		};
		const writers = [
			[
				"run.started",
				"runtime:tedi:event:agent:run.started:agent:main:main:run-dup-lifecycle:msg-1:2026-05-25T08:00:00.000Z",
				{ source: "os.chat" },
			],
			[
				"run.started",
				"runtime-agent:tedi:run-dup-lifecycle:lifecycle:1",
				{ source: "tedix-context-agent-event-subscription" },
			],
			[
				"run.started",
				"runtime:tedi:event:agent:agent:main:main:run-dup-lifecycle:1",
				{ event: "agent", stream: "lifecycle" },
			],
			[
				"run.completed",
				"runtime-agent:tedi:run-dup-lifecycle:lifecycle:177",
				{ source: "tedix-context-agent-event-subscription" },
			],
			[
				"run.completed",
				"runtime:tedi:event:agent:agent:main:main:run-dup-lifecycle:177",
				{ event: "agent", stream: "lifecycle" },
			],
		] as const;
		for (const [index, [kind, id, metadata]] of writers.entries()) {
			await client.recordEvent({
				id,
				tediId: TEDI_ID,
				kind,
				...run,
				payload: { status: kind === "run.started" ? "running" : "completed" },
				runtime: { ...AGENTS_RUNTIME, metadata },
				createdAt: `2026-05-25T08:00:0${index}.000Z`,
			});
		}

		for (const [kind, source] of [
			["run.started", "os.chat"],
			["run.completed", "tedix-context-agent-event-subscription"],
		] as const) {
			const rows = db.events.filter(
				(row) => row.kind === kind && row.runId === run.runId,
			);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.runtimeMetadata).toMatchObject({ source });
		}
	});

	it("settles a completed run when updating runtime activity throws", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const settleSubmission = vi.spyOn(
			runtimeSubmissionBridge,
			"settleTediSubmission",
		);
		const run = {
			conversationId: "agent:main:qa",
			runId: "run-activity-update-failed",
		};
		mocks.updateTediRuntimeActivity.mockImplementationOnce(() => {
			throw new Error("Runtime activity update failed");
		});

		await completeRun(client, run, "2026-05-25T08:00:07.000Z");

		expect(settleSubmission).toHaveBeenCalledExactlyOnceWith(db, {
			runId: run.runId,
			organizationId: ORG_ID,
			outcome: "settled",
		});
	});

	it("reads durable messages from received, delta, completed, and run completion events", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));

		await db.insert(tediRuntimeEvents).values([
			{
				id: "event-user",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "message.received",
				conversationId: "agent:main:qa",
				runId: "run-user",
				messageId: "message-user",
				payload: { role: "user", content: "Please check this" },
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-05-25T08:00:00.000Z",
			},
			{
				id: "event-delta-1",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "message.delta",
				conversationId: "agent:main:qa",
				runId: "run-pending",
				messageId: "message-assistant-pending",
				delta: "Working",
				payload: { role: "assistant" },
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-05-25T08:00:01.000Z",
			},
			{
				id: "event-delta-2",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "message.delta",
				conversationId: "agent:main:qa",
				runId: "run-pending",
				messageId: "message-assistant-pending",
				delta: "Working now",
				payload: { role: "assistant" },
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-05-25T08:00:02.000Z",
			},
			{
				id: "event-assistant",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "message.completed",
				conversationId: "agent:main:qa",
				runId: "run-done",
				messageId: "message-assistant-done",
				payload: {
					role: "assistant",
					content: "Finished",
					toolCallIds: ["tool-1"],
				},
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-05-25T08:00:03.000Z",
			},
			{
				id: "event-run-complete",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "run.completed",
				conversationId: "agent:main:qa",
				runId: "run-done",
				messageId: "message-user",
				payload: { status: "completed" },
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-05-25T08:00:04.000Z",
			},
		]);

		const result = await client.readMessages({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			limit: 20,
		});

		expect(result.messages).toEqual([
			expect.objectContaining({
				id: "message-user",
				role: "user",
				status: "pending",
				content: "Please check this",
				// Ψ5 Part B: user turns stamp `startedAt` from the
				// `message.received` row time directly.
				startedAt: "2026-05-25T08:00:00.000Z",
			}),
			expect.objectContaining({
				id: "assistant:run-pending",
				role: "assistant",
				status: "pending",
				content: "Working now",
				// Ψ5 Part B: in-flight assistant turn — `startedAt` lands on
				// the FIRST delta (08:00:01), not the latest (08:00:02), so
				// the WORKED FOR pill measures from first chunk on reload.
				startedAt: "2026-05-25T08:00:01.000Z",
			}),
			expect.objectContaining({
				id: "message-assistant-done",
				role: "assistant",
				status: "completed",
				content: "Finished",
				// Ψ5 Part B: completed-only turn (no preceding delta in this
				// fixture) — `startedAt` falls back to the `message.completed`
				// row time, yielding a "0s" pill rather than no pill.
				startedAt: "2026-05-25T08:00:03.000Z",
				completedAt: "2026-05-25T08:00:03.000Z",
				toolCallIds: ["tool-1"],
			}),
		]);
	});

	it("enqueue writes the input/run ledger and records dispatch failure", async () => {
		const db = createRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const client = createRuntimeClient(context);
		vi.spyOn(crypto, "randomUUID").mockReturnValueOnce("message-uuid");
		const settleSubmission = vi.spyOn(
			runtimeSubmissionBridge,
			"settleTediSubmission",
		);
		mocks.injectAgentMessage.mockResolvedValue({
			error: "runtime busy",
			success: false,
			session_key: "agent:main:qa",
		});

		const result = await client.enqueueMessage({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			content: "Can you inspect this?",
			idempotencyKey: "enqueue-key",
		});
		await Promise.all(context.waitUntilPromises);

		expect(result).toMatchObject({
			idempotencyKey: "enqueue-key",
			status: "failed",
			error: "runtime busy",
		});
		expect(db.events).toEqual([
			expect.objectContaining({
				kind: "run.failed",
				runId: "enqueue-key",
				messageId: "message-uuid",
				payload: { error: "runtime busy", reason: "dispatch_failed" },
			}),
		]);
		const scoped = await client.listEvents({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			limit: 20,
		});
		expect(scoped.events).toEqual([
			expect.objectContaining({ kind: "run.failed", runId: "enqueue-key" }),
		]);
		// The pre-admitted submission is settled, not left running until the sweep.
		expect(settleSubmission).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				runId: `${TEDI_ID}:mcp:enqueue-key`,
				outcome: "failed",
			}),
		);
	});

	it("transcribes an isolate audio attachment and injects the transcript into the turn", async () => {
		const db = createRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const client = createRuntimeClient(context);
		mocks.transcribeAudioAttachment.mockResolvedValue({
			text: "remind me to call the dentist",
			provider: "azure",
		});
		mocks.injectAgentMessage.mockResolvedValue({
			run_id: "alpha:mcp:isolate-enqueue-key",
			success: true,
			session_key: "agent:main:qa",
		});
		const transcript =
			"[Voice message transcript]\nremind me to call the dentist";

		await client.enqueueMessage({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			// Voice-note-only sends carry a placeholder the transcript replaces.
			content: " ",
			idempotencyKey: "isolate-enqueue-key",
			attachments: [
				{
					content: "SGVsbG8=",
					durationMs: 5400,
					fileName: "voice.wav",
					mimeType: "audio/wav",
					size: 5,
					type: "audio",
				},
			],
		});
		await Promise.all(context.waitUntilPromises);

		expect(mocks.injectAgentMessage).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ message: transcript, async: true }),
		);
		const received = db.events.find((r) => r.kind === "message.received");
		expect(received?.payload).toMatchObject({
			role: "user",
			content: transcript,
			metadata: {
				voiceTranscript: {
					transcript: "remind me to call the dentist",
					provider: "azure",
				},
			},
			// The audio is retained as an event ref for replay.
			attachments: [
				expect.objectContaining({
					content: "data:audio/wav;base64,SGVsbG8=",
					fileName: "voice.wav",
				}),
			],
		});
	});

	it("fails soft when isolate transcription throws — runs the turn with a clear note", async () => {
		const context = createContext(createRuntimeDb()) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const client = createRuntimeClient(context);
		mocks.transcribeAudioAttachment.mockRejectedValue(
			new Error("Azure STT failed (404)"),
		);
		mocks.injectAgentMessage.mockResolvedValue({
			success: true,
			session_key: "agent:main:qa",
		});

		await client.enqueueMessage({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			content: "here",
			idempotencyKey: "isolate-audio-fail-key",
			attachments: [
				{
					content: "SGVsbG8=",
					fileName: "voice.wav",
					mimeType: "audio/wav",
					type: "audio",
				},
			],
		});
		await Promise.all(context.waitUntilPromises);

		expect(mocks.injectAgentMessage).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				message: "here\n\n[audio transcription failed: Azure STT failed (404)]",
				attachments: [expect.objectContaining({ fileName: "voice.wav" })],
			}),
		);
	});

	// soft-delete (`tedi_session_states.deletedAt`) must hide a conversation
	// from EVERY consumer (MCP/analytics/audit), not just the Tedix OS client.
	function seedConversation(
		db: ReturnType<typeof createRuntimeDb>,
		conversationId: string,
	) {
		db.events.push(
			normalizeRuntimeEventInsert({
				id: `evt-${conversationId}`,
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "message.received",
				conversationId,
				runId: "run-x",
				messageId: "msg-x",
				payload: { role: "user", content: `hi from ${conversationId}` },
				runtimeBackend: "cloudflare-agents",
			}),
		);
	}

	function seedCompaction(
		db: ReturnType<typeof createRuntimeDb>,
		input: {
			id: string;
			conversationId: string;
			createdAt: string;
			summary: string;
			checkpoint?: Record<string, unknown>;
		},
	) {
		db.events.push(
			normalizeRuntimeEventInsert({
				id: input.id,
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "context.compacted",
				conversationId: input.conversationId,
				payload: {
					summary: input.summary,
					firstKeptEntryId: `${input.id}:kept`,
					tokensBefore: 12_345,
					...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
				},
				runtimeBackend: "cloudflare-agents",
				createdAt: input.createdAt,
			}),
		);
	}

	function softDelete(
		db: ReturnType<typeof createRuntimeDb>,
		sessionKey: string,
		userId = "user-deleter",
	) {
		db.sessionStates.push({
			id: `state-${sessionKey}`,
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			userId,
			sessionKey,
			title: null,
			pinnedAt: null,
			deletedAt: "2026-05-25T09:00:00.000Z",
			lastSeenAt: null,
			createdAt: "2026-05-25T07:00:00.000Z",
			updatedAt: "2026-05-25T09:00:00.000Z",
		});
	}

	it("excludes soft-deleted conversations from listConversations (org-scoped)", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		seedConversation(db, "agent:main:keep");
		seedConversation(db, "agent:main:gone");
		// Deleted by a DIFFERENT user — org-scoped hiding applies regardless.
		softDelete(db, "agent:main:gone", "someone-else");

		const list = await client.listConversations({ tediId: TEDI_ID });
		expect(list.conversations.map((c) => c.id)).toEqual(["agent:main:keep"]);
	});

	it("returns the latest durable compaction state without changing transcript messages", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const checkpoint = {
			version: 1,
			coveredThroughEntryId: "compaction-latest:covered",
			capabilityBindings: [],
			artifactRevisions: [],
			pendingApprovals: [],
			workReferences: [],
			toolResultDependencies: [],
			contextSources: [],
			truncated: false,
			checkpointDigest: `sha256:${"d".repeat(64)}`,
		};
		seedConversation(db, "agent:main:keep");
		seedCompaction(db, {
			id: "compaction-old",
			conversationId: "agent:main:keep",
			createdAt: "2026-05-25T08:01:00.000Z",
			summary: "Old summary",
		});
		seedCompaction(db, {
			id: "compaction-latest",
			conversationId: "agent:main:keep",
			createdAt: "2026-05-25T08:02:00.000Z",
			summary: "Latest summary",
			checkpoint,
		});
		seedCompaction(db, {
			id: "compaction-other",
			conversationId: "agent:main:other",
			createdAt: "2026-05-25T08:03:00.000Z",
			summary: "Wrong conversation",
		});

		const transcript = await client.readMessages({
			tediId: TEDI_ID,
			conversationId: "agent:main:keep",
		});

		expect(transcript.messages).toEqual([
			expect.objectContaining({
				content: "hi from agent:main:keep",
				role: "user",
			}),
		]);
		expect(transcript.compaction).toEqual({
			summary: "Latest summary",
			firstKeptEntryId: "compaction-latest:kept",
			tokensBefore: 12_345,
			createdAt: "2026-05-25T08:02:00.000Z",
			checkpoint,
		});
	});

	it("returns an empty transcript for a soft-deleted conversation in readMessages", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		seedConversation(db, "agent:main:gone");
		seedCompaction(db, {
			id: "compaction-deleted",
			conversationId: "agent:main:gone",
			createdAt: "2026-05-25T08:02:00.000Z",
			summary: "Must stay hidden",
		});
		softDelete(db, "agent:main:gone");

		const transcript = await client.readMessages({
			tediId: TEDI_ID,
			conversationId: "agent:main:gone",
		});
		expect(transcript.messages).toEqual([]);
		expect(transcript.compaction).toBeNull();
		expect(transcript.nextCursor).toBeNull();
	});

	it("routes async enqueue for isolate tedis through isolate inject under the canonical session", async () => {
		mockTedi({ runtimeKind: "agent", isolateAgentId: "alpha" });
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		const runId = `${TEDI_ID}:mcp:isolate-enqueue-key`;
		const recordStarted = vi.spyOn(
			runtimeSubmissionBridge,
			"recordTediSubmissionStarted",
		);
		mocks.injectAgentMessage.mockResolvedValue({
			run_id: runId,
			success: true,
			session_key: "agent:main:main",
		});
		vi.spyOn(crypto, "randomUUID").mockReturnValueOnce("message-uuid");

		const result = await client.enqueueMessage({
			tediId: TEDI_ID,
			conversationId: "agent:main",
			content: "Durable isolate async send",
			idempotencyKey: "isolate-enqueue-key",
			metadata: { source: "test" },
		});

		expect(result).toMatchObject({
			idempotencyKey: "isolate-enqueue-key",
			conversationId: "agent:main:main",
			runId,
			status: "queued",
		});
		// Pre-admit and run.started must address the same submission row.
		expect(
			recordStarted.mock.calls.map(([, admission]) => admission.runId),
		).toEqual([runId, runId]);
		expect(mocks.enqueueRuntimeChatMessage).not.toHaveBeenCalled();
		expect(mocks.injectAgentMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				baseUrl: expect.stringContaining("alpha.tedi.tedix.tech"),
			}),
			{
				message: "Durable isolate async send",
				session: "agent:main:main",
				clientRequestId: "isolate-enqueue-key",
				metadata: { source: "test" },
				async: true,
			},
		);

		// Isolate async accept returns the real predicted run id, so the API can
		// safely expose the accepted user turn immediately without stranding rows
		// under the raw idempotency key.
		const events = await client.listEvents({
			tediId: TEDI_ID,
			conversationId: "alpha:agent:main:main",
			limit: 20,
		});
		expect(events.events.toReversed().map((event) => event.kind)).toEqual([
			"message.received",
			"run.started",
		]);
		const received = events.events.find(
			(event) => event.kind === "message.received",
		);
		expect(received).toMatchObject({
			id: `${runId}:0`,
			runId,
			payload: {
				role: "user",
				content: "Durable isolate async send",
				metadata: { source: "test" },
			},
		});
	});

	it.each([
		["service-binding", "message-api-chat"],
		["apikey", "agent:main:message-api-chat"],
	] as const)(
		"routes a run-ended reply from %s to %s",
		async (authType, session) => {
			mockTedi({ runtimeKind: "agent", isolateAgentId: "alpha" });
			const context = createContext(createRuntimeDb());
			const client = createRuntimeClient(
				authType === "service-binding"
					? buildInternalServiceBindingContext(context, ORG_ID)
					: context,
			);
			mocks.injectAgentMessage.mockResolvedValue({
				run_id: "alpha:mcp:agent-run-ended_attempt-1",
				success: true,
				session_key: session,
			});

			await expect(
				client.enqueueMessage({
					tediId: TEDI_ID,
					conversationId: "message-api-chat",
					content: "The run ended: cancelled.",
					idempotencyKey: "agent-run-ended:attempt-1",
					metadata: { source: "agent-run-ended", dispatchMode: "async" },
				}),
			).resolves.toMatchObject({ status: "queued", conversationId: session });
			expect(mocks.injectAgentMessage).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ session, async: true }),
			);
		},
	);

	describe("ledger pre-admit", () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("settles the pre-admitted row failed when injectAgentMessage throws", async () => {
			mockTedi({ runtimeKind: "agent", isolateAgentId: "alpha" });
			const db = createRuntimeDb();
			const client = createRuntimeClient(createContext(db));
			const settleSpy = vi.spyOn(
				runtimeSubmissionBridge,
				"settleTediSubmission",
			);
			mocks.injectAgentMessage.mockRejectedValue(
				new Error("network unreachable"),
			);

			const result = await client.enqueueMessage({
				tediId: TEDI_ID,
				conversationId: "agent:main:qa",
				content: "Dispatch throws",
				idempotencyKey: "predict-throw-key",
			});

			expect(result.status).toBe("failed");
			expect(settleSpy).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					runId: `${TEDI_ID}:mcp:predict-throw-key`,
					outcome: "failed",
				}),
			);
		});

		it("observes late child events by canonical tedi id after a cold accept timeout", async () => {
			mockTedi({ runtimeKind: "agent", isolateAgentId: "alpha" });
			const db = createRuntimeDb();
			const client = createRuntimeClient(createContext(db));
			const settleSpy = vi.spyOn(
				runtimeSubmissionBridge,
				"settleTediSubmission",
			);
			mocks.injectAgentMessage.mockRejectedValue(
				new ProvisioningHttpError(
					"Tedi runtime request timed out after 12000ms",
					504,
					"",
					true,
				),
			);

			const result = await client.enqueueMessage({
				tediId: TEDI_ID,
				conversationId: "agent:main:qa",
				content: "Cold admission remains supervised",
				idempotencyKey: "cold-timeout-key",
			});

			expect(result).toEqual({
				idempotencyKey: "cold-timeout-key",
				conversationId: "agent:main:qa",
				runId: `${TEDI_ID}:mcp:cold-timeout-key`,
				status: "queued",
			});
			expect(mocks.injectAgentMessage).toHaveBeenCalledTimes(1);
			expect(settleSpy).not.toHaveBeenCalled();
			const events = await client.listEvents({
				tediId: TEDI_ID,
				conversationId: "alpha:agent:main:qa",
				limit: 20,
			});
			expect(events.events).toEqual([]);
			await client.recordEvent({
				tediId: TEDI_ID,
				kind: "message.completed",
				conversationId: "alpha:agent:main:qa",
				runId: `${TEDI_ID}:mcp:cold-timeout-key`,
				payload: {
					role: "assistant",
					content: "Summary from the fetched page",
				},
			});
			const observed = await client.listEvents({
				tediId: TEDI_ID,
				runId: result.runId,
				limit: 20,
			});
			expect(observed.events).toEqual([
				expect.objectContaining({
					kind: "message.completed",
					payload: {
						role: "assistant",
						content: "Summary from the fetched page",
					},
				}),
			]);
		});

		it("does not claim a supervised timeout when durable pre-admission failed", async () => {
			mockTedi({ runtimeKind: "agent", isolateAgentId: "alpha" });
			const db = createRuntimeDb();
			const client = createRuntimeClient(createContext(db));
			vi.spyOn(
				runtimeSubmissionBridge,
				"recordTediSubmissionStarted",
			).mockRejectedValueOnce(new Error("ledger unavailable"));
			mocks.injectAgentMessage.mockRejectedValue(
				new ProvisioningHttpError(
					"Tedi runtime request timed out after 12000ms",
					504,
					"",
					true,
				),
			);

			const result = await client.enqueueMessage({
				tediId: TEDI_ID,
				conversationId: "agent:main:qa",
				content: "No phantom supervision",
				idempotencyKey: "unadmitted-timeout-key",
			});

			expect(result).toMatchObject({
				idempotencyKey: "unadmitted-timeout-key",
				status: "failed",
				reason: "dispatch_failed",
			});
			expect(result.runId).toBeUndefined();
			expect(mocks.injectAgentMessage).toHaveBeenCalledTimes(1);
		});

		it("a pre-admit failure never blocks dispatch — the choke-point admit remains the fallback of record", async () => {
			mockTedi({ runtimeKind: "agent", isolateAgentId: "alpha" });
			const db = createRuntimeDb();
			const client = createRuntimeClient(createContext(db));
			vi.spyOn(
				runtimeSubmissionBridge,
				"recordTediSubmissionStarted",
			).mockRejectedValueOnce(new Error("ledger unavailable"));
			mocks.injectAgentMessage.mockResolvedValue({
				run_id: "alpha:mcp:predict-fail-soft-key",
				success: true,
				session_key: "agent:main:qa",
			});

			const result = await client.enqueueMessage({
				tediId: TEDI_ID,
				conversationId: "agent:main:qa",
				content: "Pre-admit throws but dispatch still succeeds",
				idempotencyKey: "predict-fail-soft-key",
			});

			expect(result.status).toBe("queued");
			expect(result.runId).toBe("alpha:mcp:predict-fail-soft-key");
			expect(mocks.injectAgentMessage).toHaveBeenCalled();
		});
	});

	it("preflight bails enqueueMessage with runtime_unavailable when isolate tedi is stopped", async () => {
		// Simulate a paused/stopped isolate tedi — healthForIsolateTedi returns "stopped".
		mockTedi({
			runtimeKind: "agent",
			isolateAgentId: "alpha",
			status: "paused",
		});
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		vi.spyOn(crypto, "randomUUID").mockReturnValueOnce("message-preflight");

		const result = await client.enqueueMessage({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			content: "attempt to dispatch to dead runtime",
			idempotencyKey: "preflight-key",
		});

		// Preflight must bail before inject is called.
		expect(mocks.injectAgentMessage).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			idempotencyKey: "preflight-key",
			status: "failed",
			reason: "runtime_unavailable",
		});

		// A run.failed event must be written with preflightOnly: true so callers
		// and Mission Control can categorise the failure as boot-phase, not inject.
		const events = await db
			.select()
			.from(tediRuntimeEvents)
			.orderBy(tediRuntimeEvents.createdAt);
		expect(events.map((e) => e.kind)).toEqual(["run.failed"]);
		expect(events[0]?.payload).toMatchObject({
			reason: "runtime_unavailable",
		});
		expect(
			(events[0]?.runtimeMetadata as { preflightOnly?: boolean } | null)
				?.preflightOnly,
		).toBe(true);
	});

	it("stopRun stamps durable abort intent BEFORE the runtime cancel, and the stamp survives a thrown ProvisioningHttpError", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		mocks.cancelRuntimeTurn.mockRejectedValue(
			new ProvisioningHttpError("Tedi runtime request failed", 521),
		);

		await expect(
			client.stopRun({
				tediId: TEDI_ID,
				runId: `${TEDI_ID}:mcp:turn-abort-1`,
				conversationId: "agent:main:qa",
				reason: "operator_canceled",
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

		// The durable intent was recorded even though the cancel RPC was lost.
		expect(mocks.requestSubmissionAbort).toHaveBeenCalledTimes(1);
		expect(mocks.requestSubmissionAbort).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				submissionId: `sub:${TEDI_ID}:mcp:turn-abort-1`,
				organizationId: ORG_ID,
				reason: "operator_canceled",
			}),
		);
		// Stamp-before-action: the stamp preceded the runtime cancel attempt.
		expect(
			mocks.requestSubmissionAbort.mock.invocationCallOrder[0],
		).toBeLessThan(mocks.cancelRuntimeTurn.mock.invocationCallOrder[0] ?? 0);
		// And no run.canceled event was written (the cancel itself failed).
		expect(db.events.some((event) => event.kind === "run.canceled")).toBe(
			false,
		);
	});

	it("stopRun on an isolate tedi routes through cancelRuntimeTurn (not stopRuntimeRun)", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		// agent runtimeKind = isolate
		mockTedi({ runtimeKind: "agent" });
		mocks.cancelRuntimeTurn.mockResolvedValue({ success: true });

		const result = await client.stopRun({
			tediId: TEDI_ID,
			runId: `${TEDI_ID}:mcp:some-turn-key`,
			conversationId: "agent:main:qa",
			reason: "operator_canceled",
		});

		expect(result.ok).toBe(true);
		expect(result.event).toMatchObject({
			tediId: TEDI_ID,
			runId: `${TEDI_ID}:mcp:some-turn-key`,
			kind: "run.canceled",
		});
		// Must call cancelRuntimeTurn with the turnKey segment extracted from runId
		expect(mocks.cancelRuntimeTurn).toHaveBeenCalledTimes(1);
		expect(mocks.cancelRuntimeTurn.mock.calls[0]?.[1]).toEqual({
			clientRequestId: "some-turn-key",
			runId: `${TEDI_ID}:mcp:some-turn-key`,
		});
		// Must NOT fall back to runtime stopRuntimeRun
		expect(mocks.stopRuntimeRun).not.toHaveBeenCalled();
	});

	it("records artifacts, emits artifact events, and reads the artifact back without private locations", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));

		const recorded = await client.recordArtifact({
			tediId: TEDI_ID,
			id: "artifact-1",
			conversationId: "agent:main:qa",
			runId: "run-1",
			messageId: "message-1",
			kind: "document",
			name: "notes.md",
			mimeType: "text/markdown",
			uri: "https://example.com/registry-only/notes.md",
			sizeBytes: 42,
			metadata: { source: "test" },
			createdAt: "2026-05-25T08:00:00.000Z",
		});
		const listed = await client.listArtifacts({
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
		});
		const read = await client.getArtifact({
			tediId: TEDI_ID,
			artifactId: "artifact-1",
		});

		expect(recorded.artifact).toMatchObject({
			id: "artifact-1",
			accessClassification: "runtime_private",
		});
		expect(recorded.artifact.metadata).toBeUndefined();
		expect(recorded.artifact.uri).toBeUndefined();
		expect(listed.artifacts).toEqual([recorded.artifact]);
		expect(read.artifact).toEqual(recorded.artifact);
		expect(db.artifacts).toHaveLength(1);
		expect(db.events).toEqual([
			expect.objectContaining({
				kind: "artifact.created",
				artifactId: "artifact-1",
			}),
		]);
		const eventArtifact = db.events[0]?.payload?.artifact as Record<
			string,
			unknown
		>;
		expect(eventArtifact.id).toBe("artifact-1");
		expect(eventArtifact.uri).toBeUndefined();
		expect(eventArtifact.metadata).toBeUndefined();
	});

	it("does not expose a peer tedi private artifact location to a trusted runtime", async () => {
		const db = createRuntimeDb();
		await db.insert(tediArtifacts).values({
			id: "peer-private-artifact",
			organizationId: ORG_ID,
			tediId: "peer-tedi",
			kind: "file",
			name: "peer.txt",
			uri: "r2://private/peer.txt",
			metadata: { secret: "peer" },
			accessClassification: "runtime_private",
			publicationState: "ready",
		});

		const result = await createRuntimeClient(
			trustedRuntimeContext(db, "tedis:read"),
		).getArtifact({
			tediId: TEDI_ID,
			artifactId: "peer-private-artifact",
		});

		expect(result.artifact.tediId).toBe("peer-tedi");
		expect(result.artifact.uri).toBeUndefined();
		expect(result.artifact.metadata).toBeUndefined();
	});

	it("accepts a trusted retry whose persisted payload came back in jsonb key order", async () => {
		const db = createRuntimeDb();
		await db.insert(tediArtifacts).values({
			id: "jsonb-artifact",
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			conversationId: "agent:main:qa",
			runId: "run-jsonb",
			kind: "document",
			name: "jsonb.md",
			contentDigest: "a".repeat(64),
			accessClassification: "runtime_private",
			publicationState: "ready",
			createdAt: "2026-09-23T00:00:00.000Z",
		});
		const input = {
			id: "run-jsonb:native-tool.call-1.completed",
			tediId: TEDI_ID,
			kind: "tool.completed" as const,
			conversationId: "agent:main:qa",
			runId: "run-jsonb",
			createdAt: "2026-09-23T00:00:01.000Z",
			payload: {
				surface: "native_tool",
				name: "exec",
				ok: true,
				producedArtifactIds: ["jsonb-artifact"],
				artifactContributionReceipt: {
					version: 1,
					artifactIds: ["jsonb-artifact"],
					completeness: "observed_prefix",
					observations: [],
				},
			},
		};
		// Postgres jsonb orders keys by length, then bytes.
		await db.insert(tediRuntimeEvents).values({
			...input,
			payload: {
				ok: true,
				name: "exec",
				surface: "native_tool",
				producedArtifactIds: ["jsonb-artifact"],
				artifactContributionReceipt: {
					version: 1,
					artifactIds: ["jsonb-artifact"],
					observations: [],
					completeness: "observed_prefix",
				},
			},
			organizationId: ORG_ID,
			runtimeBackend: "cloudflare-agents",
		});
		mocks.recordContribution.mockResolvedValueOnce({ created: true });
		await expect(
			createRuntimeClient(trustedRuntimeContext(db, "tedis:write")).recordEvent(
				input,
			),
		).resolves.toMatchObject({ event: { id: input.id } });
		expect(mocks.recordContribution).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				artifactId: "jsonb-artifact",
				producerRuntimeEventId: input.id,
			}),
		);
	});

	it.each([
		["replays", "run-legacy:artifact:workstation_process:job:stdout"],
		["rejects", "run-legacy:artifact:other:job:stdout"],
	])(
		"%s a null-conversation contribution claim for %s",
		async (outcome, artifactId) => {
			const db = createRuntimeDb();
			await db.insert(tediArtifacts).values({
				id: artifactId,
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				conversationId: null,
				runId: "run-legacy",
				kind: "log",
				name: "workstation_process/job/stdout.log",
				metadata: {
					source: "workstation_process",
					subKind: "workstation_process",
					producer: "workstation-adapter",
				},
				contentDigest: "a".repeat(64),
				accessClassification: "runtime_private",
				publicationState: "ready",
				createdAt: "2026-09-23T00:00:00.000Z",
			});
			mocks.recordContribution.mockResolvedValueOnce({ created: true });
			const recording = createRuntimeClient(
				trustedRuntimeContext(db, "tedis:write"),
			).recordEvent({
				id: "legacy-contribution",
				tediId: TEDI_ID,
				kind: "tool.completed",
				conversationId: "agent:main:delegation",
				runId: "run-legacy",
				payload: {
					artifactContributionReceipt: {
						version: 1,
						artifactIds: [artifactId],
						completeness: "observed_prefix",
						observations: [],
					},
				},
				createdAt: "2026-09-23T00:00:00.000Z",
			});

			if (outcome === "rejects") {
				await expect(recording).rejects.toMatchObject({ code: "CONFLICT" });
				return;
			}
			await recording;
			expect(mocks.recordContribution).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					artifactId,
					allowLegacyNullConversation: true,
				}),
			);
		},
	);

	async function historicalContributionFixture(
		options: {
			persisted?: boolean;
			foreign?: "organization" | "tedi";
			unbound?: boolean;
		} = {},
	) {
		const db = createRuntimeDb();
		const artifactId = `${options.unbound ? TEDI_ID : "producer-run"}:artifact:v2:deliverable:report.md`;
		await db.insert(tediArtifacts).values({
			id: artifactId,
			organizationId: options.foreign === "organization" ? "other-org" : ORG_ID,
			tediId: options.foreign === "tedi" ? "other-tedi" : TEDI_ID,
			conversationId: options.unbound ? null : "producer-conversation",
			runId: options.unbound ? null : "producer-run",
			kind: "document",
			name: "report.md",
			metadata: { subKind: "deliverable", producer: "tedi-tool" },
			contentDigest: "a".repeat(64),
			accessClassification: "runtime_private",
			publicationState: "ready",
			createdAt: "2026-09-23T00:00:00.000Z",
		});
		const input = {
			id: "consumer-run:native-tool.call-1.completed",
			tediId: TEDI_ID,
			kind: "tool.completed" as const,
			conversationId: "consumer-conversation",
			runId: "consumer-run",
			createdAt: "2026-09-23T00:00:01.000Z",
			payload: {
				surface: "native_tool",
				name: "record_artifact",
				producedArtifactIds: [artifactId],
				artifactContributionReceipt: {
					version: 1,
					artifactIds: [artifactId],
					completeness: "observed_prefix",
					observations: [],
				},
			},
		};
		if (options.persisted !== false)
			await db.insert(tediRuntimeEvents).values({
				...input,
				organizationId: ORG_ID,
				runtimeBackend: "cloudflare-agents",
			});
		const context = trustedRuntimeContext(db, "tedis:write");
		return { db, context, input, client: createRuntimeClient(context) };
	}

	it.each([false, true])(
		"records historical contribution rejection once without rewriting custody or granting a receipt (unbound=%s)",
		async (unbound) => {
			const { db, input, client } = await historicalContributionFixture({
				unbound,
			});
			const audit = await vi.importActual<
				typeof import("@tedix/db/queries/audit")
			>("@tedix/db/queries/audit");
			mocks.insertAuditEvent.mockImplementation(audit.insertAuditEvent);
			const eventsBefore = await db.select().from(tediRuntimeEvents);
			const artifactsBefore = await db.select().from(tediArtifacts);
			for (let retry = 0; retry < 2; retry++) {
				const result = await client.recordEvent(input);
				expect(result.event).toMatchObject({
					id: input.id,
					payload: input.payload,
					createdAt: input.createdAt,
				});
			}
			expect(await db.select().from(tediRuntimeEvents)).toEqual(eventsBefore);
			expect(await db.select().from(tediArtifacts)).toEqual(artifactsBefore);
			expect(mocks.recordContribution).not.toHaveBeenCalled();
			const rows = await db.select().from(auditEvents);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				organizationId: ORG_ID,
				action: "cognitive_runtime.artifact_contribution_rejected",
				resourceId: input.id,
				metadata: {
					reason: "producer_context_mismatch",
					disposition: "rejected",
					runId: "consumer-run",
					artifactRunId: unbound ? null : "producer-run",
				},
			});
		},
	);

	it.each([
		"fresh",
		"organization",
		"tedi",
		"payload",
		"timestamp",
		"run",
		"conversation",
		"sequence",
		"runtime",
		"untrusted",
	] as const)(
		"does not acknowledge a %s contribution mismatch",
		async (mismatch) => {
			const fixture = await historicalContributionFixture({
				persisted: mismatch !== "fresh",
				foreign:
					mismatch === "organization" || mismatch === "tedi"
						? mismatch
						: undefined,
			});
			const { db, context, input } = fixture;
			if (mismatch === "payload") input.payload.name = "exec";
			if (mismatch === "timestamp")
				input.createdAt = "2026-09-23T00:00:02.000Z";
			if (mismatch === "run") input.runId = "changed-run";
			if (mismatch === "conversation")
				input.conversationId = "changed-conversation";
			if (mismatch === "untrusted") context.authType = "apikey";
			const request =
				mismatch === "sequence"
					? { ...input, sequence: 1 }
					: mismatch === "runtime"
						? {
								...input,
								runtime: {
									backend: "cloudflare-agents" as const,
									externalId: "changed-runtime",
								},
							}
						: input;
			await expect(
				createRuntimeClient(context).recordEvent(request),
			).rejects.toMatchObject({
				code: mismatch === "untrusted" ? "FORBIDDEN" : "CONFLICT",
			});
			expect(mocks.recordContribution).not.toHaveBeenCalled();
			expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
			expect(await db.select().from(tediRuntimeEvents)).toHaveLength(
				mismatch === "fresh" ? 0 : 1,
			);
		},
	);

	it("keeps historical delivery retryable when its rejection audit cannot be persisted", async () => {
		const { client, input } = await historicalContributionFixture();
		mocks.insertAuditEvent.mockRejectedValueOnce(
			new Error("audit unavailable"),
		);
		await expect(client.recordEvent(input)).rejects.toThrow(
			"audit unavailable",
		);
		expect(mocks.recordContribution).not.toHaveBeenCalled();
	});

	it("rejects unowned R2 references when recording and when minting share links", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));

		await expect(
			client.recordArtifact({
				tediId: TEDI_ID,
				id: "foreign-r2",
				kind: "document",
				name: "foreign.md",
				uri: "r2://test-tedi-artifacts/other-tedi/artifacts/secret.md",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		await db.insert(tediArtifacts).values([
			{
				id: "legacy-unsafe",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "document",
				name: "unsafe.md",
				uri: "r2://test-skill-artifacts/another-tenant/secret.md",
				createdAt: "2026-09-22T00:00:00.000Z",
			},
			{
				id: "peer-workstation",
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				kind: "log",
				name: "peer-stdout.log",
				uri: "r2://tedi-storage/orgs/org-1/tedis/22222222-2222-4222-8222-222222222222/workstations/coding/processes/p/terminal/stdout.log",
				createdAt: "2026-09-22T00:00:00.000Z",
			},
		]);
		for (const artifactId of ["legacy-unsafe", "peer-workstation"]) {
			await expect(
				client.createArtifactShareLink({ tediId: TEDI_ID, artifactId }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	});

	it("lets a tedi read a peer artifact only within the same organization", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(createContext(db));
		await db.insert(tediArtifacts).values([
			{
				id: "peer-artifact",
				organizationId: ORG_ID,
				tediId: "peer-tedi",
				kind: "log",
				name: "peer-proof.json",
				uri: "r2://test-tedi-artifacts/peer-tedi/artifacts/deliverable/peer-proof.json",
				createdAt: "2026-08-31T00:00:00.000Z",
			},
			{
				id: "foreign-artifact",
				organizationId: "other-org",
				tediId: "foreign-tedi",
				kind: "log",
				name: "foreign-proof.json",
				uri: "r2://test-tedi-artifacts/foreign-tedi/artifacts/deliverable/foreign-proof.json",
				createdAt: "2026-08-31T00:00:00.000Z",
			},
		]);

		await expect(
			client.getArtifact({ tediId: TEDI_ID, artifactId: "peer-artifact" }),
		).resolves.toMatchObject({
			artifact: { id: "peer-artifact", tediId: "peer-tedi" },
		});
		await expect(
			client.getArtifact({ tediId: TEDI_ID, artifactId: "foreign-artifact" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("records the server-computed digest for an uploaded source file", async () => {
		const db = createRuntimeDb();
		const context = createContext(db);
		const put = vi.fn(async () => {
			expect(await getTediArtifactClaim(db, "raw-source-1")).toMatchObject({
				id: "raw-source-1",
			});
			return { key: "created" };
		});
		(
			context.env as CloudflareEnv & { TEDI_R2_BUCKET: { put: typeof put } }
		).TEDI_R2_BUCKET = { put };
		const client = createRuntimeClient(context);

		const recorded = await client.recordArtifact({
			tediId: TEDI_ID,
			id: "raw-source-1",
			kind: "file",
			name: "invoice.xml",
			mimeType: "application/xml",
			content: '<invoice id="1" />',
			metadata: { projectKey: "FINANCE-AUDIT" },
		});

		expect(put).toHaveBeenCalledOnce();
		const firstKey = put.mock.calls[0]?.[0];
		expect(put.mock.calls[0]?.[2]).toMatchObject({
			onlyIf: { etagDoesNotMatch: "*" },
		});
		expect(firstKey).toMatch(
			new RegExp(
				`^${TEDI_ID}/artifacts/deliverable/[0-9a-f]{64}/[0-9a-f]{64}/invoice\\.xml$`,
			),
		);
		expect(recorded.artifact).toMatchObject({
			sizeBytes: 18,
			metadata: undefined,
			accessClassification: "runtime_private",
		});

		await client.recordArtifact({
			tediId: TEDI_ID,
			id: "raw-source-2",
			kind: "file",
			name: "invoice.xml",
			content: '<invoice id="2" />',
		});
		expect(put).toHaveBeenCalledTimes(2);
		expect(put.mock.calls[1]?.[0]).not.toBe(firstKey);
	});

	const governedFile = {
		tediId: TEDI_ID,
		kind: "file" as const,
		name: "source.txt",
		content: "governed bytes",
	};
	const emptyEnvelope = JSON.stringify({ version: 1, sources: [] });

	it("rejects source-derived recording without durable storage before claiming", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(sourceDerivedContext(db, emptyEnvelope));

		await expect(
			client.recordArtifact({ ...governedFile, id: "derived-no-bucket" }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(db.artifacts).toHaveLength(0);
		expect(db.events).toHaveLength(0);
	});

	it("verifies existing immutable bytes and leaves a failed new claim pending", async () => {
		const db = createRuntimeDb();
		let storedBytes = "different bytes";
		const head = vi.fn(async () => ({
			size: 14,
			httpMetadata: { contentType: "text/plain; charset=utf-8" },
		}));
		const get = vi.fn(async () => ({
			arrayBuffer: async () => new TextEncoder().encode(storedBytes).buffer,
		}));
		const client = createRuntimeClient(
			sourceDerivedContext(db, emptyEnvelope, {
				put: vi.fn(async () => null),
				head,
				get,
			}),
		);
		const record = () =>
			client.recordArtifact({ ...governedFile, id: "derived-conflict" });

		await expect(record()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(head).toHaveBeenCalledOnce();
		expect(get).toHaveBeenCalledOnce();
		expect(db.artifacts).toEqual([
			expect.objectContaining({
				id: "derived-conflict",
				publicationState: "pending",
			}),
		]);
		expect(db.events).toHaveLength(0);

		storedBytes = "governed bytes";
		await expect(record()).resolves.toMatchObject({
			artifact: { id: "derived-conflict" },
		});
		expect(db.artifacts[0]).toMatchObject({ publicationState: "ready" });
		expect(db.events).toHaveLength(1);

		storedBytes = "different bytes";
		await expect(record()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(db.artifacts[0]).toMatchObject({ publicationState: "ready" });
		expect(db.events).toHaveLength(1);
	});

	it.each([
		["size", { size: 99, contentType: "text/plain; charset=utf-8" }],
		["content type", { size: 14, contentType: "application/json" }],
	])(
		"reports a stored body with a different %s as CONFLICT",
		async (_label, stored) => {
			const db = createRuntimeDb();
			const get = vi.fn(async () => ({
				arrayBuffer: async () =>
					new TextEncoder().encode("governed bytes").buffer,
			}));
			const client = createRuntimeClient(
				sourceDerivedContext(db, emptyEnvelope, {
					put: vi.fn(async () => null),
					head: vi.fn(async () => ({
						size: stored.size,
						httpMetadata: { contentType: stored.contentType },
					})),
					get,
				}),
			);

			await expect(
				client.recordArtifact({ ...governedFile, id: "derived-mismatch" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(get).not.toHaveBeenCalled();
		},
	);

	it("does not report a failing R2 write as a CONFLICT", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(
			sourceDerivedContext(db, emptyEnvelope, {
				put: vi.fn(async () => {
					throw new Error("R2 internal error");
				}),
			}),
		);

		await expect(
			client.recordArtifact({ ...governedFile, id: "derived-put-throws" }),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
		expect(db.artifacts[0]).toMatchObject({ publicationState: "pending" });
		expect(db.events).toHaveLength(0);
	});

	it("keeps malformed execution envelopes source-derived but unverifiable", async () => {
		const db = createRuntimeDb();
		const client = createRuntimeClient(
			sourceDerivedContext(db, "not-json", {
				put: vi.fn(async () => ({ key: "created" })),
			}),
		);

		await client.recordArtifact({
			...governedFile,
			id: "derived-malformed-envelope",
		});
		expect(db.artifacts[0]).toMatchObject({
			accessClassification: "runtime_private",
			producerExecutionId: null,
			accessEnvelope: null,
			publicationState: "ready",
		});
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "artifact.producer_unverifiable",
				resourceId: "derived-malformed-envelope",
				metadata: expect.objectContaining({
					reason: "malformed_execution_access_envelope",
				}),
			}),
		);
	});

	it("rejects cross-owner artifact ids before any single or bundle storage effect", async () => {
		const db = createRuntimeDb();
		await db.insert(tediArtifacts).values([
			{
				id: "peer-collision",
				organizationId: ORG_ID,
				tediId: "peer-tedi",
				kind: "file",
				name: "peer.txt",
				uri: "r2://victim/peer",
				createdAt: "2026-08-31T00:00:00.000Z",
			},
			{
				id: "foreign-collision",
				organizationId: "other-org",
				tediId: "foreign-tedi",
				kind: "file",
				name: "foreign.txt",
				uri: "r2://victim/foreign",
				createdAt: "2026-08-31T00:00:00.000Z",
			},
		]);
		const context = createContext(db);
		const put = vi.fn(async () => undefined);
		const list = vi.fn(async () => ({ objects: [{ key: "stale" }] }));
		const deleteObjects = vi.fn(async () => undefined);
		(
			context.env as CloudflareEnv & { TEDI_R2_BUCKET: unknown }
		).TEDI_R2_BUCKET = {
			put,
			list,
			delete: deleteObjects,
		};
		const client = createRuntimeClient(context);
		await expect(
			client.recordArtifact({
				tediId: TEDI_ID,
				id: "malformed-bundle",
				kind: "document",
				name: "bad bundle",
				files: [
					{ path: "index.html", content: "valid first file" },
					{ path: "../escape.js", content: "invalid last file" },
				],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			db.artifacts.find((artifact) => artifact.id === "malformed-bundle"),
		).toBeUndefined();
		await expect(
			client.recordArtifact({
				tediId: TEDI_ID,
				id: "duplicate-paths",
				kind: "document",
				name: "site",
				files: [
					{ path: "index.html", content: "one" },
					{ path: "/index.html", content: "two" },
				],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			db.artifacts.find((artifact) => artifact.id === "duplicate-paths"),
		).toBeUndefined();

		await expect(
			client.recordArtifact({
				tediId: TEDI_ID,
				id: "peer-collision",
				kind: "file",
				name: "attacker.txt",
				content: "attacker bytes",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			client.recordArtifact({
				tediId: TEDI_ID,
				id: "foreign-collision",
				kind: "document",
				name: "dashboard",
				files: [{ path: "index.html", content: "attacker bundle" }],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			client.recordArtifact({
				tediId: TEDI_ID,
				id: "peer-collision",
				kind: "file",
				name: "repointed.txt",
				uri: "https://attacker.invalid/payload",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		expect(put).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
		expect(deleteObjects).not.toHaveBeenCalled();
		expect(
			db.artifacts.find((artifact) => artifact.id === "peer-collision"),
		).toMatchObject({
			tediId: "peer-tedi",
			name: "peer.txt",
			uri: "r2://victim/peer",
		});
	});
});

// Inbox wake: a terminal child event wakes its parent Home conversation.

function stubKernel(context: BaseContext, wakeAlarm?: Promise<void>) {
	const calls = {
		scheduleWakeAlarm: [] as Array<[string, string, string]>,
		mirrorChildApprovalBlocked: [] as unknown[],
		clearChildApprovalBlocked: [] as unknown[],
	};
	const kernel = {
		scheduleWakeAlarm: async (...args: [string, string, string]) => {
			calls.scheduleWakeAlarm.push(args);
			await wakeAlarm;
		},
		mirrorChildApprovalBlocked: async (input: unknown) => {
			calls.mirrorChildApprovalBlocked.push(input);
		},
		clearChildApprovalBlocked: async (input: unknown) => {
			calls.clearChildApprovalBlocked.push(input);
		},
	};
	(context.env as unknown as { KERNEL: unknown }).KERNEL = {
		get: () => kernel,
		idFromName: (name: string) => ({ toString: () => name }),
	};
	return calls;
}

function createWakeContext(wakeAlarm?: Promise<void>) {
	const db = createRuntimeDb();
	const context = createContext(db) as BaseContext & {
		waitUntilPromises: Promise<unknown>[];
	};
	return {
		context,
		kernel: stubKernel(context, wakeAlarm),
		wakeRows: () => db.select().from(kernelWakeQueue),
		insertParentRun: (row: Partial<typeof kernelRuntimeRuns.$inferInsert>) =>
			db.insert(kernelRuntimeRuns).values({
				id: "krr-1",
				organizationId: ORG_ID,
				conversationId: "kernel:conv-home-fallback",
				status: "running",
				runtimeBackend: "cloudflare-agents",
				startedAt: "2026-06-20T00:00:00.000Z",
				createdAt: "2026-06-20T00:00:00.000Z",
				updatedAt: "2026-06-20T00:00:00.000Z",
				...row,
			}),
	};
}

describe("notifyKernelChildComplete (inbox-wake PHASE-1)", () => {
	it("cross-org guard drops the wake without writing to queue or calling DO", async () => {
		const { context, kernel, wakeRows } = createWakeContext();

		await notifyKernelChildComplete(context, {
			childRunId: "run-b",
			childStatus: "failed",
			childOrganizationId: "org-child",
			parentOrganizationId: "org-parent",
			parentConversationId: "conv-home-2",
		});

		expect(await wakeRows()).toHaveLength(0);
		expect(kernel.scheduleWakeAlarm).toHaveLength(0);
	});

	it.each([true, false])(
		"returns after inserting the wake when the alarm stays pending (waitUntil: %s)",
		async (hasWaitUntil) => {
			const alarm = Promise.withResolvers<void>();
			const { context, wakeRows, kernel } = createWakeContext(alarm.promise);
			if (!hasWaitUntil) delete context.waitUntil;

			try {
				await notifyKernelChildComplete(context, {
					childRunId: "run-pending-alarm",
					childStatus: "completed",
					childOrganizationId: ORG_ID,
					parentOrganizationId: ORG_ID,
					parentConversationId: "conv-home",
				});

				expect((await wakeRows()).map((row) => row.childRunId)).toEqual([
					"run-pending-alarm",
				]);
				expect(kernel.scheduleWakeAlarm).toEqual([
					["conv-home", "run-pending-alarm", "completed"],
				]);
				expect(context.waitUntilPromises).toHaveLength(hasWaitUntil ? 1 : 0);
			} finally {
				alarm.resolve();
			}
		},
	);

	it("N child completions for the same conversation each write a queue row and call scheduleWakeAlarm", async () => {
		const { context, kernel, wakeRows } = createWakeContext();
		const runs = ["run-c1", "run-c2", "run-c3"];

		for (const childRunId of runs) {
			await notifyKernelChildComplete(context, {
				childRunId,
				childStatus: "completed",
				childOrganizationId: ORG_ID,
				parentOrganizationId: ORG_ID,
				parentConversationId: "conv-home-3",
			});
		}

		// KernelDO debounces the alarms; that is covered by its own tests.
		expect((await wakeRows()).map((row) => row.childRunId).sort()).toEqual(
			runs,
		);
		expect(
			kernel.scheduleWakeAlarm.map(([conversation]) => conversation),
		).toEqual(["conv-home-3", "conv-home-3", "conv-home-3"]);
	});
});

// Terminal child events carry no homeConversationId in runtime.metadata, so
// recordEvent finds the parent through kernel_runtime_runs.
describe("recordEvent inbox-wake parent-lookup fallback", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
		mockTedi({ runtimeKind: "agent" });
	});

	const CHILD_RUN = "child-run-fallback-1";

	async function recordChildCompletion(
		wake: ReturnType<typeof createWakeContext>,
		runId: string,
	) {
		await createRuntimeClient(wake.context).recordEvent({
			tediId: TEDI_ID,
			kind: "run.completed",
			conversationId: "agent:main:qa",
			runId,
			runtime: { backend: "cloudflare-agents", metadata: {} },
			createdAt: "2026-06-20T00:00:00.000Z",
		});
		await Promise.all(wake.context.waitUntilPromises);
	}

	it("waits before both retries after transient parent lookup failures", async () => {
		const wake = createWakeContext();
		await wake.insertParentRun({ childRunId: CHILD_RUN });
		const lookupParent = chatDispatch.findDirectKernelParentRun;
		const attemptTimes: number[] = [];
		const failLookup = async () => {
			attemptTimes.push(performance.now());
			throw new Error("temporary parent lookup failure");
		};
		const lookup = vi
			.spyOn(chatDispatch, "findDirectKernelParentRun")
			.mockImplementationOnce(failLookup)
			.mockImplementationOnce(failLookup)
			.mockImplementationOnce((...args) => {
				attemptTimes.push(performance.now());
				return lookupParent(...args);
			});

		try {
			await recordChildCompletion(wake, CHILD_RUN);

			expect(lookup).toHaveBeenCalledTimes(3);
			expect(attemptTimes[1]! - attemptTimes[0]!).toBeGreaterThanOrEqual(45);
			expect(attemptTimes[2]! - attemptTimes[1]!).toBeGreaterThanOrEqual(45);
			expect(wake.kernel.scheduleWakeAlarm).toEqual([
				["kernel:conv-home-fallback", CHILD_RUN, "completed"],
			]);
		} finally {
			lookup.mockRestore();
		}
	});

	it.each([
		[
			"a parent row bound to the child run",
			{ childRunId: CHILD_RUN, delegatedTediId: TEDI_ID, status: "completed" },
		],
		[
			"a multi-tedi plan assignment",
			{
				runtimeBackend: "custom" as const,
				metadata: {
					homePlan: {
						id: "plan-1",
						status: "dispatching",
						summary: "Two required branches",
						source: "kernelRuntime.plan.v1",
						createdAt: "2026-06-20T00:00:00.000Z",
						assignments: [
							{
								id: "assignment-1",
								ownerTediId: TEDI_ID,
								ownerLabel: "CTO",
								routeKind: "agent",
								objective: "Inspect convergence",
								expectedEvidence: ["Terminal proof"],
								risk: "low",
								confidence: 0.9,
								requiresApproval: true,
								required: true,
								status: "running",
								childRunId: CHILD_RUN,
							},
						],
						dependencies: [],
					},
				},
			},
		],
	] as const)("wakes the parent found through %s", async (_label, parent) => {
		const wake = createWakeContext();
		await wake.insertParentRun(
			parent as Partial<typeof kernelRuntimeRuns.$inferInsert>,
		);

		await recordChildCompletion(wake, CHILD_RUN);

		expect((await wake.wakeRows()).map((row) => row.childRunId)).toEqual([
			CHILD_RUN,
		]);
		expect(
			wake.kernel.scheduleWakeAlarm.map(([conversation]) => conversation),
		).toEqual(["kernel:conv-home-fallback"]);
	});

	it("does NOT fire a wake when no parent kernel_runtime_runs row exists for the child run", async () => {
		const wake = createWakeContext();

		await recordChildCompletion(wake, "child-run-orphan");

		expect(await wake.wakeRows()).toHaveLength(0);
		expect(wake.kernel.scheduleWakeAlarm).toHaveLength(0);
	});
});

describe("normalizeRuntimeEvent canonical usage promotion", () => {
	const row = (payload: Record<string, unknown>) =>
		normalizeRuntimeEventInsert({
			id: "evt-run-completed",
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			kind: "run.completed",
			runId: "tedi-1:mcp:turn-1",
			payload,
			runtimeBackend: "cloudflare-agents",
		});

	it("promotes payload.usage from the run.completed writer payload, never from tokensUsed alone", () => {
		// The isolate ledger mirror and kernel turn writers emit both fields.
		const event = normalizeRuntimeEvent(
			row({
				tokensUsed: 1280,
				usage: {
					provider: "azure-openai",
					model: "gpt-5-1-preview",
					inputTokens: 1200,
					outputTokens: 80,
					cacheReadTokens: null,
					cacheWriteTokens: null,
				},
			}),
		);
		expect(event.usage).toEqual({
			provider: "azure-openai",
			model: "gpt-5-1-preview",
			inputTokens: 1200,
			outputTokens: 80,
			reasoningTokens: null,
			cacheReadTokens: null,
			cacheWriteTokens: null,
		});
		expect(
			normalizeRuntimeEvent(row({ tokensUsed: 1280 })).usage,
		).toBeUndefined();
	});
});

describe("notifyKernelChildApprovalBlock", () => {
	it("mirrors an approval.requested event without waitUntil", async () => {
		mockTedi({ runtimeKind: "agent" });
		const { context, kernel } = createWakeContext();
		delete context.waitUntil;

		await createRuntimeClient(context).recordEvent({
			tediId: TEDI_ID,
			kind: "approval.requested",
			conversationId: "agent:main:qa",
			runId: "child-run-approval",
			payload: { approvalRequestId: "approval-1" },
			runtime: {
				backend: "cloudflare-agents",
				metadata: { homeConversationId: "home:approval" },
			},
			createdAt: "2026-06-20T00:00:00.000Z",
		});

		expect(kernel.mirrorChildApprovalBlocked).toEqual([
			{
				parentConversationId: "home:approval",
				childRunId: "child-run-approval",
				approvalRequestId: "approval-1",
				delegatedTediId: TEDI_ID,
			},
		]);
	});

	it("mirrors and clears delegated approval blocks through KernelDO state", async () => {
		const { context, kernel } = createWakeContext();
		const block = {
			childRunId: "child-run-approval",
			childOrganizationId: ORG_ID,
			parentOrganizationId: ORG_ID,
			parentConversationId: "home:approval",
			approvalRequestId: "approval-1",
			delegatedTediId: "tedi-cto",
		};

		await notifyKernelChildApprovalBlock(context, { ...block, blocked: true });
		await notifyKernelChildApprovalBlock(context, { ...block, blocked: false });

		expect(kernel.mirrorChildApprovalBlocked).toEqual([
			{
				parentConversationId: "home:approval",
				childRunId: "child-run-approval",
				approvalRequestId: "approval-1",
				delegatedTediId: "tedi-cto",
			},
		]);
		expect(kernel.clearChildApprovalBlocked).toEqual([
			{
				parentConversationId: "home:approval",
				childRunId: "child-run-approval",
				approvalRequestId: "approval-1",
			},
		]);
	});
});
