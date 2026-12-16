/**
 * Every admission-plane rejection is a typed client error.
 *
 * The admission queries throw `WorkControlError` / `WorkAdmissionError`; the
 * attempt ledger throws `WorkFactoryError`. `startAttempt` and
 * `replaceAdmissionSpecification` used to map only the ledger's errors, so a
 * "Resource <key> lacks capacity" verdict or a specification naming a pool
 * that does not exist surfaced as HTTP 500 instead of a rejection the caller
 * can act on.
 */

import { ORPCError } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	WorkAdmissionError,
	WorkAdmissionSpecificationError,
} from "@tedix/db/queries/work-items/admissions";
import type { BaseContext } from "../../orpc";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";

/** Neither error leaf is an exported subpath; both mappers key on name + code. */
function namedError(name: string, code: string, message: string) {
	return Object.assign(new Error(`${code}: ${message}`), { name, code });
}
const workControlError = (code: string, message: string) =>
	namedError("WorkControlError", code, message);

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	ownerAdmin: vi.fn(),
	activeMember: vi.fn(),
	external: vi.fn(),
	tediAccess: vi.fn(),
	start: vi.fn(),
	heartbeat: vi.fn(),
	admit: vi.fn(),
	releaseHolds: vi.fn(),
	replace: vi.fn(),
	readiness: vi.fn(),
	preview: vi.fn(),
	grant: vi.fn(),
	project: vi.fn(),
	appendSteps: vi.fn(),
	submitEvidence: vi.fn(),
	observer: vi.fn(),
	normalizeEvidence: vi.fn(),
}));

vi.mock("./policy-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("./policy-helpers")>()),
	assertWorkItemAccess: mocks.access,
	requireOwnerAdminWorkItemAuthor: mocks.ownerAdmin,
}));
vi.mock("../work-items-principal", async (importOriginal) => ({
	...(await importOriginal<typeof import("../work-items-principal")>()),
	verifiedExternalAgent: mocks.external,
	verifiedActiveUserMembership: mocks.activeMember,
	assertTediAccess: mocks.tediAccess,
	workObservationPrincipal: mocks.observer,
}));
vi.mock(
	"@tedix/db/queries/work-items/attempt-steps",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/attempt-steps")
		>()),
		appendWorkAttemptSteps: mocks.appendSteps,
	}),
);
vi.mock("@tedix/db/queries/work-items/evidence", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/work-items/evidence")
	>()),
	submitWorkItemEvidence: mocks.submitEvidence,
}));
vi.mock(
	"../../../services/work-evidence-resolution",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../services/work-evidence-resolution")
		>()),
		normalizeSubmittedEvidence: mocks.normalizeEvidence,
	}),
);
vi.mock("@tedix/db/queries/work-items/attempts", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/work-items/attempts")
	>()),
	startWorkItemAttempt: mocks.start,
}));
vi.mock("@tedix/db/queries/work-items/attempt-heartbeat", () => ({
	heartbeatWorkItemAttempt: mocks.heartbeat,
}));
vi.mock("@tedix/db/queries/work-items/resources", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/work-items/resources")
	>()),
	releaseWorkAdmissionHolds: mocks.releaseHolds,
}));
vi.mock(
	"@tedix/db/queries/work-items/admission-specifications",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/admission-specifications")
		>()),
		replaceWorkAdmissionSpecification: mocks.replace,
	}),
);
vi.mock(
	"@tedix/db/queries/work-items/lane-attempt-grants",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/lane-attempt-grants")
		>()),
		grantLaneAttempt: mocks.grant,
	}),
);
vi.mock("@tedix/db/queries/projects", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/projects")>()),
	getProjectById: mocks.project,
}));
vi.mock("@tedix/db/queries/work-items/readiness", () => ({
	deriveWorkItemReadiness: mocks.readiness,
	readWorkItemReadiness: async () => ({
		workItem,
		readiness: await mocks.readiness(),
	}),
}));
vi.mock("./attempt-admission", async (importOriginal) => ({
	...(await importOriginal<typeof import("./attempt-admission")>()),
	admitWorkAttempt: mocks.admit,
	previewWorkAttempt: mocks.preview,
}));

import { heartbeatAttemptProcedure } from "./attempt-heartbeat-settle";
import { startAttemptProcedure } from "./attempt-start";
import { grantLaneAttemptProcedure } from "./work-item-attempts";
import { replaceAdmissionSpecificationProcedure } from "./factory-lifecycle";
import { appendAttemptStepsProcedure } from "./attempt-steps";
import { submitEvidenceProcedure } from "./work-item-evidence";
import { getReadinessProcedure } from "./work-item-readiness";

const workItem = {
	id: "11111111-1111-4111-8111-111111111111",
	orgId: "org-1",
	version: 3,
	admissionSpecRevision: "rev-3",
	accountableOwnerType: null,
	accountableOwnerId: null,
};

function start(env: object = {}) {
	return startAttemptProcedure["~orpc"].handler!({
		input: { id: workItem.id },
		context: { db: {}, env, tediId: "tedi-1" } as BaseContext,
		path: ["workItems", "startAttempt"],
		procedure: startAttemptProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

function replace() {
	return replaceAdmissionSpecificationProcedure["~orpc"].handler!({
		input: {
			id: workItem.id,
			expectedWorkItemVersion: 3,
			expectedAdmissionSpecRevision: "rev-3",
			specification: {
				resources: [{ resourceKey: "file:repo:missing.ts", quantity: 1 }],
				budget: null,
			},
		},
		context: { db: {}, userId: "user-1" } as BaseContext,
		path: ["workItems", "replaceAdmissionSpecification"],
		procedure: replaceAdmissionSpecificationProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

async function caught(run: () => Promise<unknown>) {
	try {
		await run();
	} catch (error) {
		return error;
	}
	throw new Error("expected the handler to reject");
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.access.mockResolvedValue(workItem);
	mocks.ownerAdmin.mockResolvedValue("user-1");
	mocks.external.mockResolvedValue(null);
	mocks.tediAccess.mockResolvedValue(undefined);
	mocks.readiness.mockResolvedValue({
		workItemId: workItem.id,
		state: "evaluation_required",
		ready: false,
		derivedAt: "2026-11-08T00:00:00.000Z",
		reasons: [
			{
				code: "evaluation_required",
				detail: "Applicable budget envelope was not evaluated",
			},
		],
		gates: [
			"disposition",
			"purpose",
			"dependencies",
			"capabilities",
			"approvals",
			"risk",
			"budget",
			"resources",
			"task_contract",
			"attempt",
		].map((gate) => ({
			gate,
			evaluation: ["budget", "resources"].includes(gate) ? "unknown" : "passed",
			detail: "Context-free readiness",
		})),
	});
});

function readiness(context: Partial<BaseContext> = {}) {
	return getReadinessProcedure["~orpc"].handler!({
		input: { id: workItem.id },
		context: { db: {}, organizationId: "org-1", ...context } as BaseContext,
		path: ["workItems", "getReadiness"],
		procedure: getReadinessProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

const heartbeatAttemptId = "22222222-2222-4222-8222-222222222222";

function heartbeat() {
	return heartbeatAttemptProcedure["~orpc"].handler!({
		input: { id: workItem.id, attemptId: heartbeatAttemptId },
		context: {
			db: {},
			env: {},
			organizationId: workItem.orgId,
		} as BaseContext,
		path: ["workItems", "heartbeatAttempt"],
		procedure: heartbeatAttemptProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

it("renews using the verified executor and scoped Attempt without reading Work", async () => {
	const executor = {
		type: "external_agent",
		id: "agent-1",
		sessionId: "session-1",
	};
	mocks.external.mockResolvedValue({
		executor,
		externalSessionKey: "t3:session-1",
	});
	const renewed = { id: heartbeatAttemptId };
	mocks.heartbeat.mockResolvedValue(renewed);

	expect(await heartbeat()).toBe(renewed);
	expect(mocks.heartbeat).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			orgId: workItem.orgId,
			workItemId: workItem.id,
			attemptId: heartbeatAttemptId,
			executor,
			sessionId: executor.sessionId,
			externalSessionKey: "t3:session-1",
		}),
	);
	expect(mocks.access).not.toHaveBeenCalled();
});

it("returns a terminal conflict for the exact stale heartbeat", async () => {
	mocks.external.mockResolvedValue({
		executor: { type: "external_agent", id: "agent-1", sessionId: "session-1" },
		externalSessionKey: "t3:session-1",
	});
	mocks.heartbeat.mockRejectedValue(
		new WorkFactoryError("STALE_ATTEMPT", "expired"),
	);
	await expect(heartbeat()).rejects.toMatchObject({
		code: "CONFLICT",
		data: {
			reason: "STALE_ATTEMPT",
			attemptId: heartbeatAttemptId,
			retryable: false,
		},
		message: expect.stringMatching(/no longer current.*stop.*do not retry/i),
	});
	expect(mocks.access).toHaveBeenCalledWith(
		expect.objectContaining({ organizationId: workItem.orgId }),
		workItem.id,
	);
});

it("returns a paused conflict without reading Work and logs one timing event", async () => {
	mocks.external.mockResolvedValue({
		executor: { type: "external_agent", id: "agent-1", sessionId: "session-1" },
		externalSessionKey: "t3:session-1",
	});
	mocks.heartbeat.mockRejectedValue(
		new WorkFactoryError("ATTEMPT_PAUSED", "resume before heartbeating"),
	);
	const info = vi.spyOn(console, "info").mockImplementation(() => {});
	try {
		await expect(heartbeat()).rejects.toMatchObject({
			code: "CONFLICT",
			data: {
				reason: "ATTEMPT_PAUSED",
				attemptId: heartbeatAttemptId,
				retryable: false,
			},
		});
		expect(mocks.access).not.toHaveBeenCalled();
		expect(info).toHaveBeenCalledExactlyOnceWith({
			event: "work_attempt_heartbeat_timing",
			phase: "shared",
			outcome: "ATTEMPT_PAUSED",
			executorAuthMs: expect.any(Number),
			fencedRenewalMs: expect.any(Number),
			workAccessMs: 0,
			handlerMs: expect.any(Number),
		});
	} finally {
		info.mockRestore();
	}
});

describe.each([
	["STALE_ATTEMPT", "expired"],
	["ATTEMPT_PAUSED", "resume before writing"],
] as const)("a %s refusal of an Attempt write", (code, message) => {
	const expected = {
		code: "CONFLICT",
		data: { reason: code, attemptId: heartbeatAttemptId, retryable: false },
	};

	it("tells a runner not to retry step appends", async () => {
		mocks.external.mockResolvedValue({
			executor: { type: "external_agent", id: "agent-1", sessionId: "s-1" },
			externalSessionKey: "t3:s-1",
		});
		mocks.appendSteps.mockRejectedValue(new WorkFactoryError(code, message));
		await expect(
			appendAttemptStepsProcedure["~orpc"].handler!({
				input: {
					id: workItem.id,
					attemptId: heartbeatAttemptId,
					steps: [{ seq: 0, at: 1, kind: "message", text: "hello" }],
				},
				context: { db: {}, env: {} } as BaseContext,
				path: ["workItems", "appendAttemptSteps"],
				procedure: appendAttemptStepsProcedure,
				signal: undefined,
				lastEventId: undefined,
			}),
		).rejects.toMatchObject(expected);
	});

	it("tells a runner not to retry evidence submits", async () => {
		mocks.observer.mockResolvedValue({ type: "tedi", id: "tedi-1" });
		mocks.normalizeEvidence.mockResolvedValue({
			uri: "https://example.test/proof",
			metadata: {},
		});
		mocks.submitEvidence.mockRejectedValue(new WorkFactoryError(code, message));
		await expect(
			submitEvidenceProcedure["~orpc"].handler!({
				input: {
					id: workItem.id,
					attemptId: heartbeatAttemptId,
					claimKey: "verification",
					kind: "test_report",
					uri: "https://example.test/proof",
				},
				context: { db: {}, env: {} } as BaseContext,
				path: ["workItems", "submitEvidence"],
				procedure: submitEvidenceProcedure,
				signal: undefined,
				lastEventId: undefined,
			}),
		).rejects.toMatchObject(expected);
	});
});

describe("verified executor readiness", () => {
	it("previews the credential-derived external session without accepting caller facts", async () => {
		mocks.external.mockResolvedValue({
			executor: { type: "external_agent", id: "agent", sessionId: "session" },
			externalSessionKey: "codex:session",
		});
		mocks.preview.mockResolvedValue({});
		const result = await readiness();
		expect(mocks.preview).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				executor: { type: "external_agent", id: "agent", sessionId: "session" },
				externalSessionKey: "codex:session",
				workItem: expect.objectContaining({ version: 3 }),
			}),
		);
		expect(result).toMatchObject({ ready: true, state: "ready", reasons: [] });
		expect(result.gates.every((gate) => gate.evaluation === "passed")).toBe(
			true,
		);
	});
	it("keeps a landed-result hold that the runner list applies although admission would pass", async () => {
		mocks.external.mockResolvedValue({
			executor: { type: "external_agent", id: "agent", sessionId: "session" },
			externalSessionKey: "codex:session",
		});
		const held = {
			...(await mocks.readiness()),
			reasons: [
				{
					code: "evaluation_required",
					detail:
						"Runners do not start it again: Attempt a-1 landed its result on main, nothing has confirmed it, and no Check is open.",
				},
			],
		};
		mocks.readiness.mockResolvedValue(held);
		mocks.preview.mockResolvedValue({});
		expect(await readiness()).toEqual(held);
		expect(mocks.preview).not.toHaveBeenCalled();
	});
	it("stays not ready before the start date although the executor would be admitted", async () => {
		const base = await mocks.readiness();
		const wait = {
			gate: "not_before",
			evaluation: "failed",
			detail: "Waits for its start date, 2026-11-10T00:00:00.000Z.",
		};
		mocks.readiness.mockResolvedValue({
			...base,
			gates: [...base.gates, wait],
		});
		mocks.preview.mockResolvedValue({});
		const result = await readiness({ tediId: "tedi-1" });
		expect(result).toMatchObject({
			ready: false,
			state: "not_before",
			reasons: [{ code: "not_before", detail: wait.detail }],
		});
		expect(result.gates.filter((gate) => gate.evaluation !== "passed")).toEqual(
			[wait],
		);
	});
	it("checks access before previewing an authenticated tedi", async () => {
		mocks.preview.mockResolvedValue({});
		await readiness({ tediId: "tedi-1" });
		expect(mocks.tediAccess).toHaveBeenCalledWith(
			expect.anything(),
			"tedi-1",
			workItem.orgId,
		);
		expect(mocks.preview).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ executor: { type: "tedi", id: "tedi-1" } }),
		);
	});
	it("does not fall back when the supplied external session fails verification", async () => {
		mocks.external.mockRejectedValue(
			new ORPCError("UNAUTHORIZED", { message: "Inactive session" }),
		);
		await expect(readiness()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(mocks.preview).not.toHaveBeenCalled();
	});
	it.each([
		"budget_blocked",
		"resource_blocked",
		"evaluation_required",
		"task_contract_blocked",
	])(
		"retains %s and represents unevaluated actor gates honestly",
		async (code) => {
			mocks.preview.mockResolvedValue({
				rejection: { code, reason: "Canonical evaluator withheld execution" },
			});
			const result = await readiness({ tediId: "tedi-1" });
			expect(result).toMatchObject({ ready: false, state: code });
			const gate =
				code === "task_contract_blocked"
					? "task_contract"
					: code === "budget_blocked"
						? "budget"
						: "resources";
			expect(result.gates.find((g) => g.gate === gate)).toMatchObject({
				evaluation: code === "evaluation_required" ? "unknown" : "failed",
				detail: "Canonical evaluator withheld execution",
			});
		},
	);
});

describe("startAttempt admission rejections", () => {
	it("passes prepared claims to the owner and releases shared holds even if owner cleanup fails", async () => {
		const resourceClaims = [
			{ poolId: "pool", resourceKey: "device", quantity: 1, capacity: 1 },
		];
		const expiresAt = "2026-09-29T12:05:00.000Z";
		mocks.admit.mockResolvedValue({
			id: "admission",
			expiresAt,
			resourceClaims,
		});
		const reservationError = new Error("reservation RPC failed");
		const owner = {
			organizationAttemptClaim: vi
				.fn()
				.mockResolvedValue({ ok: { fence: "fence" } }),
			organizationResourceReserve: vi.fn().mockRejectedValue(reservationError),
			organizationAttemptRelease: vi
				.fn()
				.mockRejectedValue(new Error("owner unavailable")),
		};

		await expect(
			start({
				ORGANIZATION_INTERACTION_PILOT: workItem.orgId,
				WORKSPACE_RUNTIME: owner,
			}),
		).rejects.toBe(reservationError);
		expect(owner.organizationResourceReserve).toHaveBeenCalledWith(
			expect.objectContaining({
				fence: "fence",
				resources: resourceClaims,
				expiresAt,
			}),
		);
		expect(mocks.start).not.toHaveBeenCalled();
		expect(owner.organizationAttemptRelease).toHaveBeenCalledWith({
			orgId: workItem.orgId,
			workItemId: workItem.id,
			fence: "fence",
		});
		expect(mocks.releaseHolds).toHaveBeenCalledWith(
			{},
			{
				orgId: workItem.orgId,
				admissionId: "admission",
				now: expect.any(String),
			},
		);
	});

	it("maps an evaluated admission rejection to CONFLICT with its rejection code", async () => {
		mocks.admit.mockRejectedValue(
			new WorkAdmissionError(
				"resource_blocked",
				"Resource file:repo:a.ts lacks capacity",
			),
		);
		const error = await caught(start);
		expect(error).toBeInstanceOf(ORPCError);
		expect(error).toMatchObject({
			code: "CONFLICT",
			data: {
				rejectionCode: "resource_blocked",
				reason: "Resource file:repo:a.ts lacks capacity",
			},
		});
	});

	it("maps a budget rejection the same way", async () => {
		mocks.admit.mockRejectedValue(
			new WorkAdmissionError("budget_blocked", "Budget env-1 lacks capacity"),
		);
		expect(await caught(start)).toMatchObject({
			code: "CONFLICT",
			data: { rejectionCode: "budget_blocked" },
		});
	});

	it("maps a control-plane conflict from the admission queries to CONFLICT, not 500", async () => {
		mocks.admit.mockRejectedValue(
			workControlError("CONFLICT", "Work Item specification changed"),
		);
		expect(await caught(start)).toMatchObject({ code: "CONFLICT" });
	});

	it("still maps ledger errors from the attempt write", async () => {
		mocks.admit.mockResolvedValue({
			id: "adm-1",
			expiresAt: "2026-09-29T12:05:00.000Z",
		});
		mocks.start.mockRejectedValue(
			namedError(
				"WorkFactoryError",
				"STALE_ATTEMPT",
				"Attempt lost the admission race",
			),
		);
		expect(await caught(start)).toMatchObject({ code: "CONFLICT" });
	});

	it("does not swallow unrelated failures", async () => {
		mocks.admit.mockRejectedValue(new TypeError("boom"));
		expect(await caught(start)).toBeInstanceOf(TypeError);
	});
});

describe("replaceAdmissionSpecification rejections", () => {
	it("returns UNPROCESSABLE_CONTENT naming the resource keys without a pool", async () => {
		mocks.replace.mockRejectedValue(
			new WorkAdmissionSpecificationError([
				"file:repo:missing.ts",
				"feature:repo:x",
			]),
		);
		const error = await caught(replace);
		expect(error).toBeInstanceOf(ORPCError);
		expect(error).toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
			data: { missingResourceKeys: ["file:repo:missing.ts", "feature:repo:x"] },
		});
		expect((error as ORPCError<string, unknown>).message).toContain(
			"file:repo:missing.ts",
		);
	});

	it("maps the batch-level pool race to CONFLICT", async () => {
		mocks.replace.mockRejectedValue(
			workControlError(
				"CONFLICT",
				"Admission specification lost its update race or references an unavailable pool",
			),
		);
		expect(await caught(replace)).toMatchObject({ code: "CONFLICT" });
	});
});

describe("grantLaneAttempt", () => {
	const attemptId = "22222222-2222-4222-8222-222222222222";
	function grant(
		context: Partial<BaseContext>,
		expectedWorkItemVersion?: number,
	) {
		return grantLaneAttemptProcedure["~orpc"].handler!({
			input: {
				id: workItem.id,
				attemptId,
				reason: "Wasted rerun",
				expectedWorkItemVersion,
			},
			context: { db: {}, userId: "user-1", ...context } as BaseContext,
			path: ["workItems", "grantLaneAttempt"],
			procedure: grantLaneAttemptProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
	}

	it("grants only the active organization's designated LEAD and uses its verified session", async () => {
		const sqlite = createMigratedSqlite();
		const lead = "33333333-3333-4333-8333-333333333333";
		sqlite
			.prepare(
				"INSERT INTO organizations (id, name, slug, metadata) VALUES ('org-1', 'Example', 'example', ?)",
			)
			.run(
				JSON.stringify({
					delegatedApprovals: { enabled: true, leadAgents: { owner: lead } },
				}),
			);
		sqlite.exec(
			"INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, role, status) VALUES ('membership', 'org-1', 'owner', 'owner-subject', 'owner@example.test', 'owner', 'active')",
		);
		const db = createDbClient(createD1Facade(sqlite));
		mocks.access.mockResolvedValue({
			...workItem,
			disposition: "accepted",
			workKind: "coding",
			requiredAuthorities: [],
		});
		const executor = {
			type: "external_agent",
			id: lead,
			sessionId: "lead-session",
		};
		mocks.external.mockResolvedValueOnce({
			executor: { ...executor, id: "other-agent" },
		});
		await expect(grant({ db })).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.grant).not.toHaveBeenCalled();
		mocks.external.mockResolvedValue({ executor });
		await grant({ db });
		expect(mocks.ownerAdmin).not.toHaveBeenCalled();
		expect(mocks.grant).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				actor: executor,
				attemptId,
				expectedWorkItemVersion: workItem.version,
			}),
		);
		sqlite.exec("UPDATE organization_members SET role='member'");
		await expect(grant({ db })).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.grant).toHaveBeenCalledTimes(1);
	});

	it("allows an active member to grant a version-bound retry on their own Work only", async () => {
		mocks.access.mockResolvedValue({
			...workItem,
			accountableOwnerType: "user",
			accountableOwnerId: "work-owner",
		});
		mocks.activeMember.mockResolvedValueOnce({
			role: "member",
			userId: "other-member",
		});
		await expect(grant({}, workItem.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.grant).not.toHaveBeenCalled();
		mocks.activeMember.mockResolvedValueOnce({
			role: "member",
			userId: "work-owner",
		});
		await grant({}, workItem.version);
		expect(mocks.grant).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				actor: { type: "user", id: "work-owner" },
				requireFailureLimit: true,
				requireAccountableOwner: true,
			}),
		);
	});

	it("lets only a tedi a person allowed delegated Work writes act on a failure-limit hold as itself", async () => {
		const tedi = (delegatedWork?: "write") => ({
			id: "tedi-cto",
			toolPolicy: delegatedWork ? { delegatedWork } : {},
		});
		const cto = {
			tediId: "tedi-cto",
			authType: "service-binding",
			tediScopes: ["mcp:work.write", "mcp:work.admin"],
		} as Partial<BaseContext>;
		mocks.tediAccess.mockResolvedValueOnce(tedi());
		await expect(grant(cto, workItem.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		mocks.tediAccess.mockResolvedValueOnce(tedi("write"));
		await expect(
			grant({ ...cto, tediScopes: ["mcp:work.write"] }, workItem.version),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.grant).not.toHaveBeenCalled();
		mocks.tediAccess.mockResolvedValueOnce(tedi("write"));
		await grant(cto, workItem.version);
		expect(mocks.activeMember).not.toHaveBeenCalled();
		expect(mocks.grant).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				actor: { type: "tedi", id: "tedi-cto" },
				requireFailureLimit: true,
				requireAccountableOwner: false,
			}),
		);
	});

	it("lets a tedi with the grant policy act only on low or medium risk coding Work in a project it leads", async () => {
		const cto = {
			tediId: "tedi-cto",
			authType: "service-binding",
			tediScopes: ["mcp:work.write"],
		} as Partial<BaseContext>;
		const tedi = {
			id: "tedi-cto",
			toolPolicy: {
				delegatedWork: "write",
				workAttemptGrant: "low-medium-coding",
			},
		};
		const held = {
			...workItem,
			projectId: "project-1",
			disposition: "accepted",
			workKind: "coding",
			riskLevel: "low",
			requiredAuthorities: [],
			metadata: {},
			stewardType: null,
			stewardId: null,
		};
		mocks.project.mockResolvedValue({
			status: "active",
			leadTediId: "tedi-cto",
		});
		mocks.tediAccess.mockResolvedValue(tedi);
		mocks.access.mockResolvedValueOnce({ ...held, riskLevel: "high" });
		await expect(grant(cto, workItem.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		mocks.access.mockResolvedValueOnce({
			...held,
			requiredAuthorities: ["money"],
		});
		await expect(grant(cto, workItem.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		mocks.project.mockResolvedValueOnce({
			status: "active",
			leadTediId: "other-tedi",
		});
		mocks.access.mockResolvedValueOnce(held);
		await expect(grant(cto, workItem.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.grant).not.toHaveBeenCalled();
		mocks.access.mockResolvedValueOnce(held);
		await grant(cto, workItem.version);
		expect(mocks.grant).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				actor: { type: "tedi", id: "tedi-cto" },
				requireFailureLimit: true,
				requireAccountableOwner: false,
				reason: "Wasted rerun",
			}),
		);
	});

	it("records the owner as the grantor of the named Attempt", async () => {
		mocks.grant.mockResolvedValue({ id: "grant-1" });
		await grant({});
		expect(mocks.ownerAdmin).toHaveBeenCalledWith(
			expect.anything(),
			workItem.orgId,
			"Granting a lane Attempt",
		);
		expect(mocks.grant).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId,
				actor: { type: "user", id: "user-1" },
				reason: "Wasted rerun",
			}),
		);
	});
});
