/**
 * Every admission-plane rejection is a typed client error. Admission queries
 * throw `WorkControlError` / `WorkAdmissionError` and the attempt ledger throws
 * `WorkFactoryError`; an unmapped one surfaces as HTTP 500 instead of a
 * rejection the caller can act on.
 */

import { ORPCError } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	WorkAdmissionError,
	WorkAdmissionSpecificationError,
} from "@tedix/db/queries/work-items/admissions";
import type { BaseContext } from "../../orpc";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import {
	migratedCoreFixture,
	seedUnchecked,
} from "../../../../test/core-postgres";

/** Neither error leaf is an exported subpath; both mappers key on name + code. */
function namedError(name: string, code: string, message: string) {
	return Object.assign(new Error(`${code}: ${message}`), { name, code });
}
const workControlError = (code: string, message: string) =>
	namedError("WorkControlError", code, message);

const { mocks, partial } = vi.hoisted(() => ({
	mocks: Object.fromEntries(
		"access ownerAdmin activeMember external tediAccess start heartbeat admit releaseHolds replace readiness preview grant grantShared project appendSteps submitEvidence observer normalizeEvidence recordRepository providers credits"
			.split(" ")
			.map((name) => [name, vi.fn()]),
	),
	partial:
		(overrides: Record<string, unknown>) =>
		async (importOriginal: () => Promise<object>) => ({
			...(await importOriginal()),
			...overrides,
		}),
}));

vi.mock(
	"./access-guards",
	partial({
		assertWorkItemAccess: mocks.access,
		requireOwnerAdminWorkItemAuthor: mocks.ownerAdmin,
	}),
);
vi.mock(
	"../work-items-external-agent-session",
	partial({ verifiedExternalAgent: mocks.external }),
);
vi.mock(
	"../work-items-user-membership",
	partial({ verifiedActiveUserMembership: mocks.activeMember }),
);
vi.mock("../work-items-tedi-access", () => ({
	assertTediAccess: mocks.tediAccess,
}));
vi.mock(
	"../work-items-principal",
	partial({ workObservationPrincipal: mocks.observer }),
);
vi.mock(
	"@tedix/db/queries/work-items/attempt-step-writes",
	partial({ appendWorkAttemptSteps: mocks.appendSteps }),
);
vi.mock(
	"@tedix/db/queries/work-items/evidence",
	partial({ submitWorkItemEvidence: mocks.submitEvidence }),
);
vi.mock(
	"../../../services/work-evidence-resolution",
	partial({ normalizeSubmittedEvidence: mocks.normalizeEvidence }),
);
vi.mock(
	"@tedix/db/queries/work-items/attempts",
	partial({ startWorkItemAttempt: mocks.start }),
);
vi.mock(
	"@tedix/db/queries/work-items/attempt-repository",
	partial({ recordWorkAttemptRepository: mocks.recordRepository }),
);
vi.mock("@tedix/db/queries/work-items/attempt-heartbeat", () => ({
	heartbeatWorkItemAttempt: mocks.heartbeat,
}));
vi.mock(
	"@tedix/db/queries/work-items/resources",
	partial({ releaseWorkAdmissionHolds: mocks.releaseHolds }),
);
vi.mock(
	"@tedix/db/queries/work-items/admission-specifications",
	partial({ replaceWorkAdmissionSpecification: mocks.replace }),
);
vi.mock(
	"@tedix/db/queries/work-items/lane-attempt-grants",
	partial({ grantLaneAttempt: mocks.grant }),
);
vi.mock(
	"@tedix/db/queries/work-items/shared-run-limit",
	partial({ grantSharedRun: mocks.grantShared }),
);
vi.mock(
	"@tedix/db/queries/projects/crud",
	partial({ getProjectById: mocks.project }),
);
vi.mock("@tedix/db/queries/work-items/readiness", () => ({
	deriveWorkItemReadiness: mocks.readiness,
	readWorkItemReadiness: async () => ({
		workItem: readinessItem,
		readiness: await mocks.readiness(),
	}),
}));
vi.mock(
	"@tedix/db/queries/runner-policy",
	partial({ getOrganizationProviders: mocks.providers }),
);
vi.mock("../../../services/provider-credit-usage", () => ({
	readProviderCreditUsage: mocks.credits,
}));
vi.mock(
	"./attempt-admission",
	partial({
		admitWorkAttempt: mocks.admit,
		previewWorkAttempt: mocks.preview,
	}),
);

import { heartbeatAttemptProcedure } from "./attempt-heartbeat-settle";
import { pauseAttemptProcedure } from "./attempt-pause-resume";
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
let readinessItem = workItem;
const attemptId = "22222222-2222-4222-8222-222222222222";

function call(procedure: any, input: object, context: object): Promise<any> {
	return procedure["~orpc"].handler({
		input: { id: workItem.id, ...input },
		context: { db: {}, ...context } as BaseContext,
		procedure,
		path: [],
		signal: undefined,
		lastEventId: undefined,
	});
}

function asExternal(sessionId = "session-1", key = "t3:session-1") {
	const executor = { type: "external_agent", id: "agent-1", sessionId };
	mocks.external.mockResolvedValue({ executor, externalSessionKey: key });
	return executor;
}

const start = (env: object = {}) =>
	call(startAttemptProcedure, {}, { env, tediId: "tedi-1" });
const readiness = (context: Partial<BaseContext> = {}, item = workItem) => {
	readinessItem = item;
	return call(
		getReadinessProcedure,
		{},
		{ organizationId: "org-1", ...context },
	);
};
const heartbeat = () =>
	call(
		heartbeatAttemptProcedure,
		{ attemptId },
		{ env: {}, organizationId: workItem.orgId },
	);
const replace = () =>
	call(
		replaceAdmissionSpecificationProcedure,
		{
			expectedWorkItemVersion: 3,
			expectedAdmissionSpecRevision: "rev-3",
			specification: {
				resources: [{ resourceKey: "file:repo:missing.ts", quantity: 1 }],
				budget: null,
			},
		},
		{ userId: "user-1" },
	);

async function rejectsAsClientError(run: Promise<unknown>, match: object) {
	const error = await run.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(ORPCError);
	expect(error).toMatchObject(match);
}

const gates =
	"disposition purpose dependencies capabilities approvals risk budget resources task_contract attempt".split(
		" ",
	);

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
		reasons: [{ code: "evaluation_required", detail: "Budget not evaluated" }],
		gates: gates.map((gate) => ({
			gate,
			evaluation: ["budget", "resources"].includes(gate) ? "unknown" : "passed",
			detail: "Context-free readiness",
		})),
	});
});

describe("pauseAttempt", () => {
	it.each([
		{
			input: { attemptId },
			code: "NOT_FOUND",
			message: "Attempt not found",
		},
		{
			input: {},
			code: "CONFLICT",
			message: "No running Attempt on this Work Item to pause",
		},
	])(
		"returns $code when no Attempt matches $input",
		async ({ input, code, message }) => {
			const { db } = await migratedCoreFixture();
			await rejectsAsClientError(
				call(pauseAttemptProcedure, input, { db, env: {} }),
				{ code, message },
			);
		},
	);
});

describe("heartbeatAttempt", () => {
	it("renews using the verified executor and scoped Attempt without reading Work", async () => {
		const executor = asExternal();
		const renewed = { id: attemptId };
		mocks.heartbeat.mockResolvedValue(renewed);
		expect(await heartbeat()).toBe(renewed);
		expect(mocks.heartbeat).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId,
				executor,
				sessionId: executor.sessionId,
				externalSessionKey: "t3:session-1",
			}),
		);
		expect(mocks.access).not.toHaveBeenCalled();
	});

	// A stale refusal re-reads Work to keep wrong-organization errors.
	it.each([
		["STALE_ATTEMPT", true, /no longer current.*stop.*do not retry/i],
		["ATTEMPT_PAUSED", false, /resume first/],
	] as const)(
		"returns a terminal %s conflict (reads Work: %s)",
		async (reason, readsWork, message) => {
			asExternal();
			mocks.heartbeat.mockRejectedValue(
				new WorkFactoryError(reason, "resume first"),
			);
			await rejectsAsClientError(heartbeat(), {
				code: "CONFLICT",
				data: { reason, attemptId, retryable: false },
				message: expect.stringMatching(message),
			});
			if (readsWork) {
				expect(mocks.access).toHaveBeenCalledWith(
					expect.objectContaining({ organizationId: workItem.orgId }),
					workItem.id,
				);
			} else expect(mocks.access).not.toHaveBeenCalled();
		},
	);
});

describe.each(["STALE_ATTEMPT", "ATTEMPT_PAUSED"] as const)(
	"a %s refusal of an Attempt write",
	(code) => {
		const expected = {
			code: "CONFLICT",
			data: { reason: code, attemptId, retryable: false },
		};

		it("tells a runner not to retry step appends", async () => {
			asExternal("s-1", "t3:s-1");
			mocks.appendSteps.mockRejectedValue(new WorkFactoryError(code, "no"));
			const steps = [{ seq: 0, at: 1, kind: "message", text: "hello" }];
			await rejectsAsClientError(
				call(appendAttemptStepsProcedure, { attemptId, steps }, { env: {} }),
				expected,
			);
		});

		it("tells a runner not to retry evidence submits", async () => {
			const uri = "https://example.test/proof";
			mocks.observer.mockResolvedValue({ type: "tedi", id: "tedi-1" });
			mocks.normalizeEvidence.mockResolvedValue({ uri, metadata: {} });
			mocks.submitEvidence.mockRejectedValue(new WorkFactoryError(code, "no"));
			const input = {
				attemptId,
				claimKey: "verification",
				kind: "test_report",
				uri,
			};
			await rejectsAsClientError(
				call(submitEvidenceProcedure, input, { env: {} }),
				expected,
			);
		});
	},
);

describe("verified executor readiness", () => {
	it("previews the credential-derived external session without accepting caller facts", async () => {
		const executor = asExternal("session", "codex:session");
		mocks.preview.mockResolvedValue({});
		const result = await readiness();
		expect(mocks.preview).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				executor,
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
		asExternal("session", "codex:session");
		const hold = {
			code: "evaluation_required",
			detail:
				"Runners do not start it again: Attempt a-1 landed its result on main, nothing has confirmed it, and no Check is open.",
		};
		const held = { ...(await mocks.readiness()), reasons: [hold] };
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
		["budget_blocked", "budget", "failed"],
		["resource_blocked", "resources", "failed"],
		["evaluation_required", "resources", "unknown"],
		["task_contract_blocked", "task_contract", "failed"],
	])("reports %s on the %s gate", async (code, gate, evaluation) => {
		const reason = "Canonical evaluator withheld execution";
		mocks.preview.mockResolvedValue({ rejection: { code, reason } });
		const result = await readiness({ tediId: "tedi-1" });
		expect(result).toMatchObject({ ready: false, state: code });
		expect(result.gates.find((g) => g.gate === gate)).toMatchObject({
			evaluation,
			detail: reason,
		});
	});
});

describe("Work pinned to the organization's own Bedrock key", () => {
	const pool = "opencode/amazon-bedrock";
	const pinned = {
		...workItem,
		metadata: {
			laneDispatch: {
				executor: "opencode",
				model: "key/aws-bedrock/us.anthropic.claude-haiku-5-5",
			},
		},
	};

	it.each(["budget exhausted", "balance exhausted"])(
		"is held by its AWS account's credit pool: %s",
		async (constraint) => {
			mocks.access.mockResolvedValue(pinned);
			mocks.preview.mockResolvedValue({});
			mocks.providers.mockResolvedValue({
				"key/aws-bedrock": {
					enabled: true,
					apiKey: { vendor: "aws-bedrock", accountId: "111122223333" },
				},
				[pool]: {
					enabled: true,
					creditPool: { awsAccountId: "111122223333" },
				},
			});
			const reading = { id: pool, name: "Amazon Bedrock", asOf: null };
			mocks.credits.mockResolvedValue([{ ...reading, constraint }]);
			const held = {
				ready: false,
				state: "budget_blocked",
				reasons: [
					{
						code: "budget_blocked",
						// Runners recheck a "Waiting." detail without a new checkout.
						detail: expect.stringMatching(
							new RegExp(
								`^Waiting\\. Amazon Bedrock credit pool ${constraint}`,
							),
						),
					},
				],
			};
			expect(await readiness({ tediId: "tedi-1" }, pinned)).toMatchObject(held);
			await rejectsAsClientError(start(), {
				code: "CONFLICT",
				data: { rejectionCode: "budget_blocked" },
			});
			expect(mocks.admit).not.toHaveBeenCalled();

			mocks.credits.mockResolvedValue([
				{ ...reading, constraint: "available" },
			]);
			expect(await readiness({ tediId: "tedi-1" }, pinned)).toMatchObject({
				ready: true,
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
		const admissionId = "adm";
		mocks.admit.mockResolvedValue({
			id: admissionId,
			expiresAt,
			resourceClaims,
		});
		const reservationError = new Error("reservation RPC failed");
		const fence = { ok: { fence: "fence" } };
		const owner = {
			organizationAttemptClaim: vi.fn().mockResolvedValue(fence),
			organizationResourceReserve: vi.fn().mockRejectedValue(reservationError),
			organizationAttemptRelease: vi.fn().mockRejectedValue(new Error("down")),
		};
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});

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
			{ orgId: workItem.orgId, admissionId, now: expect.any(String) },
		);
		expect(warn).toHaveBeenCalledWith("Work start cleanup failed", {
			workItemId: workItem.id,
			admissionId,
			exception: { type: "Error" },
		});
	});

	const reason = "Resource file:repo:a.ts lacks capacity";
	it.each([
		[
			"an evaluated admission rejection with its rejection code",
			() =>
				mocks.admit.mockRejectedValue(
					new WorkAdmissionError("resource_blocked", reason),
				),
			{ data: { rejectionCode: "resource_blocked", reason } },
		],
		[
			"a control-plane conflict from the admission queries",
			() =>
				mocks.admit.mockRejectedValue(
					workControlError("CONFLICT", "Work Item specification changed"),
				),
			{},
		],
		[
			"a ledger error from the attempt write",
			() => {
				mocks.admit.mockResolvedValue({ id: "adm-1", expiresAt: "2026-09-29" });
				mocks.start.mockRejectedValue(
					namedError("WorkFactoryError", "STALE_ATTEMPT", "lost the race"),
				);
			},
			{},
		],
	])("maps %s to CONFLICT, not 500", async (_, arrange, match) => {
		arrange();
		await rejectsAsClientError(start(), { code: "CONFLICT", ...match });
	});

	it("does not swallow unrelated failures", async () => {
		mocks.admit.mockRejectedValue(new TypeError("boom"));
		await expect(start()).rejects.toBeInstanceOf(TypeError);
	});
});

describe("startAttempt repository forks", () => {
	it.each(["org-2", workItem.orgId])(
		"scopes the source owned by %s",
		async (sourceOrgId) => {
			const core = await migratedCoreFixture();
			const sourceWorkId = "33333333-3333-4333-8333-333333333333";
			const sourceAttemptId = "44444444-4444-4444-8444-444444444444";
			const sourceAdmissionId = "55555555-5555-4555-8555-555555555555";
			const admissionId = "66666666-6666-4666-8666-666666666666";
			const sourceName = `work-33333333-${sourceAttemptId}`;
			const sourceInfo = {
				id: "source-repo",
				name: sourceName,
				description: `tedix-work:${sourceWorkId};attempt:${sourceAttemptId};admission:${sourceAdmissionId}`,
				defaultBranch: "main",
				remote: "https://example.test/source.git",
			};
			const now = new Date().toISOString();
			const expiresAt = new Date(Date.now() + 60_000).toISOString();
			const receipt = {
				version: 1,
				provider: "cloudflare_artifacts",
				status: "ready",
				mode: "create",
				repositoryName: sourceName,
				repositoryId: sourceInfo.id,
				remote: sourceInfo.remote,
				defaultBranch: sourceInfo.defaultBranch,
				sourceRepositoryName: null,
				sourceRef: null,
				baseRevision: null,
				workItemId: sourceWorkId,
				workItemVersion: 1,
				admissionSpecRevision: "source-spec",
				admissionId: sourceAdmissionId,
				attemptId: sourceAttemptId,
				observedAt: now,
				reason: null,
			};
			// Seed historical provenance without its Work or admission; admission
			// is mocked in this suite.
			await seedUnchecked(
				core.engine,
				`INSERT INTO work_attempts
					(id, admission_id, work_item_id, org_id, executor_type, executor_id,
					 runtime_state, outcome, attempt_number, started_at, heartbeat_at, finished_at, metadata)
				VALUES ('${sourceAttemptId}', '${sourceAdmissionId}', '${sourceWorkId}', '${sourceOrgId}',
					'tedi', 'tedi-1', 'finished', 'succeeded', 1, '${now}', '${now}', '${now}',
					'${JSON.stringify({ repository: receipt })}')`,
			);
			mocks.admit.mockResolvedValue({ id: admissionId, expiresAt });
			mocks.start.mockResolvedValue({ attempt: { id: attemptId } });
			mocks.recordRepository.mockResolvedValue({ id: attemptId });
			const hash = "a".repeat(40);
			const fork = vi.fn().mockImplementation((name: string) => ({
				id: "destination-repo",
				name,
				remote: "https://example.test/destination.git",
				defaultBranch: "main",
			}));
			const get = vi.fn().mockImplementation(async (name: string) => {
				if (name !== sourceName)
					throw Object.assign(new Error("Missing"), { code: "NOT_FOUND" });
				return {
					info: async () => sourceInfo,
					log: async () => [{ hash }],
					fork,
				};
			});
			const create = vi.fn();
			const result = await call(
				startAttemptProcedure,
				{
					repository: {
						mode: "fork",
						sourceRepositoryName: sourceName,
						sourceRef: "HEAD",
					},
				},
				{
					db: core.db,
					env: { ARTIFACTS: { get, create } },
					tediId: "tedi-1",
				},
			);
			if (sourceOrgId === workItem.orgId) {
				expect(result.repository).toMatchObject({
					status: "ready",
					repositoryId: "destination-repo",
					baseRevision: hash,
				});
				expect(fork).toHaveBeenCalledOnce();
			} else {
				expect(result.repository).toMatchObject({
					status: "unavailable",
					repositoryId: null,
					reason: "Source Work Attempt repository is unavailable",
				});
				expect(get).not.toHaveBeenCalled();
				expect(fork).not.toHaveBeenCalled();
			}
			expect(create).not.toHaveBeenCalled();
			expect(mocks.recordRepository).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ repository: result.repository }),
			);
		},
	);
});

describe("replaceAdmissionSpecification rejections", () => {
	it("returns UNPROCESSABLE_CONTENT naming the resource keys without a pool", async () => {
		const keys = ["file:repo:missing.ts", "feature:repo:x"];
		mocks.replace.mockRejectedValue(new WorkAdmissionSpecificationError(keys));
		await rejectsAsClientError(replace(), {
			code: "UNPROCESSABLE_CONTENT",
			data: { missingResourceKeys: keys },
			message: expect.stringContaining("file:repo:missing.ts"),
		});
	});

	it("maps the batch-level pool race to CONFLICT", async () => {
		mocks.replace.mockRejectedValue(
			workControlError("CONFLICT", "lost its update race"),
		);
		await rejectsAsClientError(replace(), { code: "CONFLICT" });
	});
});

describe("grantLaneAttempt", () => {
	const grant = (context: object, expectedWorkItemVersion?: number) =>
		call(
			grantLaneAttemptProcedure,
			{ attemptId, reason: "Wasted rerun", expectedWorkItemVersion },
			{ userId: "user-1", ...context },
		);
	const refused = (context: object, version?: number) =>
		expect(grant(context, version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	const cto = {
		tediId: "tedi-cto",
		authType: "service-binding",
		tediScopes: ["mcp:work.write", "mcp:work.admin"],
	};
	const tediGrant = expect.objectContaining({
		actor: { type: "tedi", id: "tedi-cto" },
		requireFailureLimit: true,
		requireAccountableOwner: false,
		reason: "Wasted rerun",
	});

	it("grants only the active organization's designated LEAD and uses its verified session", async () => {
		const core = await migratedCoreFixture();
		const lead = "33333333-3333-4333-8333-333333333333";
		const metadata = {
			delegatedApprovals: { enabled: true, leadAgents: { owner: lead } },
		};
		await core.engine.query(
			"INSERT INTO organizations (id, name, slug, metadata) VALUES ('org-1', 'Example', 'example', $1)",
			[JSON.stringify(metadata)],
		);
		await core.engine.exec(
			"INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, role, status) VALUES ('membership', 'org-1', 'owner', 'owner-subject', 'owner@example.test', 'owner', 'active')",
		);
		const db = core.db;
		mocks.access.mockResolvedValue({
			...workItem,
			disposition: "accepted",
			workKind: "coding",
			requiredAuthorities: [],
		});
		const executor = { type: "external_agent", id: lead, sessionId: "lead" };
		mocks.external.mockResolvedValueOnce({
			executor: { ...executor, id: "other-agent" },
		});
		await refused({ db });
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
		await core.engine.exec("UPDATE organization_members SET role='member'");
		await refused({ db });
		expect(mocks.grant).toHaveBeenCalledTimes(1);
	});

	it("allows an active member to grant a version-bound retry on their own Work only", async () => {
		mocks.access.mockResolvedValue({
			...workItem,
			accountableOwnerType: "user",
			accountableOwnerId: "work-owner",
		});
		const member = (userId: string) =>
			mocks.activeMember.mockResolvedValueOnce({ role: "member", userId });
		member("other-member");
		await refused({}, workItem.version);
		expect(mocks.grant).not.toHaveBeenCalled();
		member("work-owner");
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
		const tedi = (delegatedWork?: "write") =>
			mocks.tediAccess.mockResolvedValueOnce({
				id: "tedi-cto",
				toolPolicy: delegatedWork ? { delegatedWork } : {},
			});
		tedi();
		await refused(cto, workItem.version);
		tedi("write");
		await refused({ ...cto, tediScopes: ["mcp:work.write"] }, workItem.version);
		expect(mocks.grant).not.toHaveBeenCalled();
		tedi("write");
		await grant(cto, workItem.version);
		expect(mocks.activeMember).not.toHaveBeenCalled();
		expect(mocks.grant).toHaveBeenCalledWith({}, tediGrant);
	});

	it("lets a tedi with the grant policy act only on low or medium risk coding Work in a project it leads", async () => {
		const writer = { ...cto, tediScopes: ["mcp:work.write"] };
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
		const project = (leadTediId: string) => ({ status: "active", leadTediId });
		mocks.project.mockResolvedValue(project("tedi-cto"));
		mocks.tediAccess.mockResolvedValue({
			id: "tedi-cto",
			toolPolicy: {
				delegatedWork: "write",
				workAttemptGrant: "low-medium-coding",
			},
		});
		mocks.access.mockResolvedValueOnce({ ...held, riskLevel: "high" });
		await refused(writer, workItem.version);
		mocks.access.mockResolvedValueOnce({
			...held,
			requiredAuthorities: ["money"],
		});
		await refused(writer, workItem.version);
		mocks.project.mockResolvedValueOnce(project("other-tedi"));
		mocks.access.mockResolvedValueOnce(held);
		await refused(writer, workItem.version);
		expect(mocks.grant).not.toHaveBeenCalled();
		mocks.access.mockResolvedValueOnce(held);
		await grant(writer, workItem.version);
		expect(mocks.grant).toHaveBeenCalledWith({}, tediGrant);
	});

	it("lets only a person who owns the Work raise its shared run limit", async () => {
		const shared = (context: object) =>
			call(
				grantLaneAttemptProcedure,
				{ reason: "One more run" },
				{ userId: "user-1", ...context },
			);
		const forbidden = (context: object) =>
			expect(shared(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
		mocks.access.mockResolvedValue({
			...workItem,
			accountableOwnerType: "user",
			accountableOwnerId: "work-owner",
		});
		await forbidden(cto);
		const member = (userId: string, role = "member") =>
			mocks.activeMember.mockResolvedValueOnce({ role, userId });
		member("other-member");
		await forbidden({});
		asExternal();
		await forbidden({});
		mocks.external.mockResolvedValue(null);
		expect(mocks.grantShared).not.toHaveBeenCalled();
		member("work-owner");
		await shared({});
		member("admin", "admin");
		await shared({});
		expect(
			mocks.grantShared.mock.calls.map(([, params]) => params),
		).toMatchObject([
			{ userId: "work-owner", requireAccountableOwner: true },
			{ userId: "admin", requireAccountableOwner: false },
		]);
		expect(mocks.grant).not.toHaveBeenCalled();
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
