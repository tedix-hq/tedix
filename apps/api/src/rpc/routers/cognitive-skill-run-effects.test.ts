import { createRouterClient } from "@orpc/server";
import { createSkillWorkflowDispatchProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows-drafts-and-certification";
import { createSkillWorkflowEventProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows-moves-and-connections";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getSkillRun: vi.fn(),
	getWorkItemById: vi.fn(),
	getOrganizationById: vi.fn(),
	verifiedActiveUserMembership: vi.fn(),
	record: vi.fn(),
	list: vi.fn(),
	assess: vi.fn(),
	getRunArtifact: vi.fn(),
	fetchNamedConnection: vi.fn(),
	callSkillRuntime: vi.fn(),
}));
vi.mock("@tedix/db/queries/artifact-reads", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/artifact-reads")>()),
	getRunArtifact: mocks.getRunArtifact,
}));
vi.mock("./connections/connection-candidates", async (load) => ({
	...(await load<typeof import("./connections/connection-candidates")>()),
	fetchNamedConnection: mocks.fetchNamedConnection,
}));
vi.mock("../../services/skill-runtime-client", async (load) => ({
	...(await load<typeof import("../../services/skill-runtime-client")>()),
	callSkillRuntime: mocks.callSkillRuntime,
}));
vi.mock("@tedix/db/queries/skill-runs/reports", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/skill-runs/reports")>()),
	getSkillRun: mocks.getSkillRun,
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (load) => ({
	...(await load<
		typeof import("@tedix/db/queries/work-items/work-item-reads")
	>()),
	getWorkItemById: mocks.getWorkItemById,
}));
vi.mock("@tedix/db/queries/organizations/records", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/organizations/records")>()),
	getOrganizationById: mocks.getOrganizationById,
}));
vi.mock("./work-items-principal", async (load) => ({
	...(await load<typeof import("./work-items-principal")>()),
	verifiedActiveUserMembership: mocks.verifiedActiveUserMembership,
}));
vi.mock("@tedix/db/queries/skill-run-effects", () => ({
	recordSkillRunEffectObservation: mocks.record,
	listSkillRunEffectObservations: mocks.list,
}));
vi.mock("../../services/jev-skill-utility", () => ({
	assessSkillUtility: mocks.assess,
}));

import { skillsContractRouter } from "./cognitive";
import { assertExpectedSkillRevision } from "./cognitive-skill-runs/shared";
import { validateConnectionRecoveryReceipt } from "./cognitive-skill-runs/connection-recovery";

describe("workflow continuation admission", () => {
	it("rejects a stale trigger revision while preserving ordinary interactive admission", () => {
		expect(() => assertExpectedSkillRevision(4, 5)).toThrow("Skill changed");
		expect(() => assertExpectedSkillRevision(5, 5)).not.toThrow();
		expect(() => assertExpectedSkillRevision(undefined, 5)).not.toThrow();
	});
	it("rejects resolved or previous-epoch reconnect events", () => {
		const eventType = "connection_recovery_" + "a".repeat(24);
		const receipt = {
			schemaVersion: 1,
			status: "waiting",
			eventType,
			executionEpoch: 2,
			stepName: "book",
			logicalCount: 1,
			namespace: "calendar",
			method: "create_event",
			requestDigest: "b".repeat(64),
			recovery: {
				providerId: "calendar",
				connectionInstanceId: "11111111-1111-4111-8111-111111111111",
				scope: "user",
				scopes: ["calendar"],
			},
		};
		expect(validateConnectionRecoveryReceipt(receipt, 2, eventType)).toEqual(
			receipt,
		);
		expect(() =>
			validateConnectionRecoveryReceipt(receipt, 3, eventType),
		).toThrow("stale");
		expect(() =>
			validateConnectionRecoveryReceipt(
				{ ...receipt, status: "resolved" },
				2,
				eventType,
			),
		).toThrow("resolved");
	});
});

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const WORK = "44444444-4444-4444-8444-444444444444";
const OBS = "55555555-5555-4555-8555-555555555555";
const TEDI = "66666666-6666-4666-8666-666666666666";

function context(
	authType: BaseContext["authType"] = "user",
	orgId = ORG,
): BaseContext {
	return {
		authType,
		organizationId: orgId,
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "production" } as CloudflareEnv,
		headers: new Headers(),
		url: new URL("https://api.tedix.test/rpc/skills"),
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		user:
			authType === "user"
				? {
						aud: "test",
						exp: 2,
						iat: 1,
						iss: "https://auth.tedix.test",
						sub: "user-1",
						dct: "tenant-1",
						permissions: ["tedis:read", "tedis:update"],
						roles: [],
					}
				: undefined,
		tediId: authType === "tedi" ? TEDI : undefined,
		tediScopes: authType === "tedi" ? ["tedis:read", "tedis:write"] : undefined,
	} as BaseContext;
}
const client = (authType?: BaseContext["authType"], orgId?: string) =>
	createRouterClient(skillsContractRouter, {
		context: context(authType, orgId),
	});

describe("workflow contract input limits", () => {
	const runInput = { skillId: RUN, tediId: TEDI };
	const eventInput = { runId: RUN, type: "content-approved" };
	// The ASCII wrapper counts once per character, and each é takes two bytes.
	const wrapperBytes = JSON.stringify({ text: "" }).length;
	const atLimit = {
		text: "é".repeat((64 * 1024 - wrapperBytes - 1) / 2) + "x",
	};
	const overLimit = { text: `${atLimit.text}x` };

	it.each([
		["skillId", "x".repeat(129)],
		["slug", "x".repeat(161)],
		["tediId", "x".repeat(129)],
		["params", overLimit],
	])("rejects oversized dispatch %s with BAD_REQUEST", async (field, value) => {
		await expect(
			client().runWorkflow({ ...runInput, [field]: value }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			cause: { issues: [expect.objectContaining({ path: [field] })] },
		});
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
	});

	it.each([
		["runId", "x".repeat(129)],
		["tediId", "x".repeat(129)],
		["type", "x".repeat(129)],
		["payload", overLimit],
	])("rejects oversized event %s with BAD_REQUEST", async (field, value) => {
		await expect(
			client().runWorkflowSendEvent({ ...eventInput, [field]: value }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			cause: { issues: [expect.objectContaining({ path: [field] })] },
		});
		expect(mocks.getSkillRun).not.toHaveBeenCalled();
	});

	it("accepts omitted records and records at exactly 64 KiB", async () => {
		const { runWorkflow } = createSkillWorkflowDispatchProcedures();
		const { runWorkflowSendEvent } = createSkillWorkflowEventProcedures();
		const runSchema = runWorkflow["~orpc"].inputSchemas[0]!;
		const eventSchema = runWorkflowSendEvent["~orpc"].inputSchemas[0]!;
		for (const params of [undefined, atLimit]) {
			expect(
				await runSchema["~standard"].validate({ ...runInput, params }),
			).toHaveProperty("value");
			expect(
				await eventSchema["~standard"].validate({
					...eventInput,
					payload: params,
				}),
			).toHaveProperty("value");
		}
	});
});

describe("reconnect events verify canonical credential ownership", () => {
	const type = "connection_recovery_" + "a".repeat(24);
	const recovery = {
		providerId: "calendar",
		connectionInstanceId: "11111111-1111-4111-8111-111111111111",
		scope: "user",
		scopes: ["calendar"],
	};
	const receipt = {
		schemaVersion: 1,
		status: "waiting",
		eventType: type,
		executionEpoch: 2,
		stepName: "book",
		logicalCount: 1,
		namespace: "calendar",
		method: "create_event",
		requestDigest: "b".repeat(64),
		recovery,
	};
	beforeEach(() => {
		mocks.getSkillRun.mockResolvedValue({
			id: RUN,
			organizationId: ORG,
			tediId: TEDI,
			status: "running",
			executionEpoch: 2,
			createdBy: "user:user-1",
			skillDoc:
				"---\ncapabilities:\n  mcp:\n    calendar: [create_event]\n---\n# Calendar",
		});
		mocks.getRunArtifact.mockResolvedValue({
			contentInline: JSON.stringify(receipt),
		});
		mocks.getOrganizationById.mockResolvedValue({
			id: ORG,
			descopeTenantId: "tenant-1",
		});
		mocks.fetchNamedConnection.mockResolvedValue({
			accessToken: "opaque",
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
		});
		mocks.callSkillRuntime.mockResolvedValue({ ok: true });
	});
	it("rechecks the pinned account and overwrites client verification claims", async () => {
		await client().runWorkflowSendEvent({
			runId: RUN,
			type,
			payload: { connectionVerified: true, account: "another" },
		});
		expect(mocks.fetchNamedConnection).toHaveBeenCalledWith(
			expect.anything(),
			{ userId: "user-1" },
			"calendar",
			recovery.connectionInstanceId,
			["calendar"],
		);
		expect(mocks.callSkillRuntime).toHaveBeenCalledWith(
			expect.anything(),
			"/event",
			{
				runId: RUN,
				expectedExecutionEpoch: 2,
				type,
				payload: { connectionVerified: true, eventType: type },
			},
		);
	});
	it("rejects a different personal owner without fetching or delivering credentials", async () => {
		mocks.getSkillRun.mockResolvedValue({
			...(await mocks.getSkillRun()),
			createdBy: "user:someone-else",
		});
		await expect(
			client().runWorkflowSendEvent({
				runId: RUN,
				type,
				payload: { connectionVerified: true },
			}),
		).rejects.toThrow("original personal connection owner");
		expect(mocks.fetchNamedConnection).not.toHaveBeenCalled();
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
	});
	it("does not send a reconnect event for missing or expired credentials", async () => {
		mocks.fetchNamedConnection.mockResolvedValue(null);
		await expect(
			client().runWorkflowSendEvent({ runId: RUN, type }),
		).rejects.toThrow("Reconnect the exact");
		mocks.fetchNamedConnection.mockResolvedValue({
			accessToken: "opaque",
			expiresAt: 1,
		});
		await expect(
			client().runWorkflowSendEvent({ runId: RUN, type }),
		).rejects.toThrow("Reconnect the exact");
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
	});
});
const write = {
	runId: RUN,
	observedState: "confirmed" as const,
	evidenceRef: "review://receipt/1",
	effectNote: "The report appeared in the recipient inbox.",
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getSkillRun.mockResolvedValue({
		id: RUN,
		organizationId: ORG,
		tediId: TEDI,
		workItemId: WORK,
		status: "completed",
	});
	mocks.getWorkItemById.mockResolvedValue({
		id: WORK,
		orgId: ORG,
		acceptedAt: "2026-09-24T00:00:00.000Z",
		acceptanceContract: { doneLooksLike: "Recipient receives the report" },
	});
	mocks.getOrganizationById.mockResolvedValue({
		metadata: { jev: { enabled: true } },
	});
	mocks.verifiedActiveUserMembership.mockResolvedValue({
		userId: "user-1",
		status: "active",
	});
	mocks.record.mockResolvedValue({
		id: OBS,
		observedState: "confirmed",
		observedAt: "2026-09-24T12:00:00.000Z",
	});
	mocks.list.mockResolvedValue({
		truncated: false,
		rows: [
			{
				id: OBS,
				source: "human_attestation",
				workItemId: WORK,
				observedState: "confirmed",
				effectNote: write.effectNote,
				evidenceRef: write.evidenceRef,
			},
		],
	});
	mocks.assess.mockResolvedValue("supports");
});

describe("run-linked effect observation", () => {
	it("admits only an active user and derives tenant, Work Item, and observer", async () => {
		expect(await client().recordRunEffectObservation(write)).toMatchObject({
			id: OBS,
			source: "human_attestation",
			workItemId: WORK,
		});
		expect(mocks.record).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG,
				skillRunId: RUN,
				workItemId: WORK,
				observerUserId: "user-1",
				source: "human_attestation",
			}),
		);
		for (const authType of ["tedi", "apikey", "service-binding"] as const) {
			await expect(
				client(authType).recordRunEffectObservation(write),
			).rejects.toThrow();
		}
		expect(mocks.record).toHaveBeenCalledTimes(1);
	});

	it("rejects foreign, nonterminal, or unaccepted runs before mutation", async () => {
		await expect(
			client("user", OTHER).recordRunEffectObservation(write),
		).rejects.toThrow();
		mocks.getSkillRun.mockResolvedValueOnce(undefined);
		await expect(client().recordRunEffectObservation(write)).rejects.toThrow();
		mocks.getSkillRun.mockResolvedValueOnce({
			id: RUN,
			organizationId: ORG,
			workItemId: WORK,
			status: "running",
		});
		await expect(client().recordRunEffectObservation(write)).rejects.toThrow();
		mocks.getWorkItemById.mockResolvedValueOnce({
			id: WORK,
			orgId: ORG,
			acceptedAt: null,
			acceptanceContract: null,
		});
		await expect(client().recordRunEffectObservation(write)).rejects.toThrow();
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it("assesses bounded human evidence without changing lifecycle", async () => {
		expect(await client().getRunUsefulness({ runId: RUN })).toMatchObject({
			alignment: "supports",
			reason: "assessment",
			evidenceSource: "human_attestation",
			observationIds: [OBS],
		});
		expect(mocks.assess).toHaveBeenCalledTimes(1);
		mocks.list.mockResolvedValueOnce({ rows: [], truncated: false });
		expect(await client().getRunUsefulness({ runId: RUN })).toMatchObject({
			alignment: "unknown",
			reason: "no_observation",
		});
		mocks.list.mockResolvedValueOnce({ rows: [], truncated: true });
		expect(await client().getRunUsefulness({ runId: RUN })).toMatchObject({
			alignment: "unknown",
			reason: "evidence_overflow",
		});
		expect(mocks.assess).toHaveBeenCalledTimes(1);
	});
});
