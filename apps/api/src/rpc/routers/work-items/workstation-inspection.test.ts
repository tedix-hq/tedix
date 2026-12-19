import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	workItem: vi.fn(),
	attempt: vi.fn(),
	recorded: vi.fn(),
	authority: vi.fn(),
	tedi: vi.fn(),
	fetch: vi.fn(),
	findPending: vi.fn(),
	getInspection: vi.fn(),
	requestInspection: vi.fn(),
	identity: vi.fn(),
}));
vi.mock("./attempt-start", () => ({
	resolveAttemptIdentity: mocks.identity,
}));

vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemById: mocks.workItem,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.attempt,
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", () => ({
	getRecordedWorkItemAttempt: mocks.recorded,
	getWorkItemIdForAttempt: vi.fn(),
}));
vi.mock("@tedix/db/queries/workstation-lease-bundle", () => ({
	getWorkstationInspectionAuthority: mocks.authority,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("@tedix/db/queries/work-items/attempt-inspections", () => ({
	findReusableWorkAttemptInspection: mocks.findPending,
	getWorkAttemptInspection: mocks.getInspection,
	reportWorkAttemptInspection: vi.fn(),
	requestWorkAttemptInspection: mocks.requestInspection,
}));

import {
	inspectAttemptRepository,
	probeAttemptChanges,
} from "./workstation-inspection";

const validResult = {
	baselineSha: "a".repeat(40),
	currentSha: "b".repeat(40),
	generationId: "generation-1",
	observedAt: "2026-09-22T00:00:00.000Z",
	nonAtomic: true,
	kind: "git",
	dataBase64: "",
	stderrBase64: "",
	exitCode: 0,
	timedOut: false,
	truncated: false,
	truncationReasons: [],
	hunks: [],
};

const workScope = { orgId: "org-1", workItemId: "work-1" };
const attemptId = "22222222-2222-4222-8222-222222222222";
const workId = "11111111-1111-4111-8111-111111111111";
const staleAttempt = new WorkFactoryError(
	"STALE_ATTEMPT",
	"Attempt is no longer authoritative",
);

function args() {
	return {
		input: {
			id: workId,
			attemptId,
			operation: "diff",
			path: "src/index.ts",
		},
		context: {
			db: "db",
			authType: "user",
			user: { sub: "owner-1" },
			userRole: "owner",
			organizationId: workScope.orgId,
			organizationMembership: {
				id: "membership-1",
				organizationId: workScope.orgId,
				subject: "owner-1",
				userId: "owner-1",
				descopeUserId: "owner-1",
				kind: "human",
				status: "active",
				role: "owner",
				customPermissions: [],
			},
			env: { TEDI_SERVICE: { fetch: mocks.fetch } },
		},
	} as unknown as Parameters<typeof inspectAttemptRepository>[0];
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.workItem.mockResolvedValue({
		id: workScope.workItemId,
		orgId: workScope.orgId,
	});
	mocks.recorded.mockResolvedValue(null);
	mocks.findPending.mockResolvedValue(null);
});

describe("OS repository inspection proxy", () => {
	beforeEach(() => {
		mocks.attempt.mockResolvedValue({
			id: "attempt-1",
			executorType: "tedi",
			executorId: "tedi-1",
		});
		mocks.tedi.mockResolvedValue({ id: "tedi-1", slug: "cto" });
		mocks.authority.mockResolvedValue({
			workstation: { id: "ws-1" },
			workstationLease: { id: "lease-1", bodyGenerationId: "generation-1" },
		});
		mocks.fetch.mockResolvedValue(Response.json(validResult));
	});

	it("forwards only server-derived tenant, lease, Work and generation authority", async () => {
		await inspectAttemptRepository(args());
		const request = mocks.fetch.mock.calls[0]![0] as Request;
		expect(request.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(request.headers.get("X-Tedix-Tedi-Id")).toBe("tedi-1");
		expect(mocks.tedi).toHaveBeenCalledWith("db", "tedi-1", "org-1");
		expect(mocks.authority).toHaveBeenCalledWith("db", {
			...workScope,
			attemptId: "attempt-1",
			tediId: "tedi-1",
		});
		expect(await request.json()).toMatchObject({
			leaseId: "lease-1",
			workstationId: "ws-1",
			workItemId: "work-1",
			generationId: "generation-1",
		});
	});

	it("denies a same-org member even with secrets authority", async () => {
		const request = args();
		request.context.organizationMembership!.role = "member";
		request.context.userRole = "member";
		request.context.userPermissionOverrides = ["secrets:manage"];
		await expect(inspectAttemptRepository(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("owner or admin"),
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("denies an owner without explicit secrets authority before provider execution", async () => {
		const request = args();
		request.context.userRole = "member";
		await expect(inspectAttemptRepository(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("secrets management"),
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("denies a machine principal", async () => {
		const request = args();
		request.context.authType = "apikey";
		request.context.user = undefined;
		await expect(inspectAttemptRepository(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
			data: { reason: "user_principal_required" },
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("denies cross-tenant inspection before resolving Attempt authority", async () => {
		mocks.workItem.mockResolvedValue({
			id: workScope.workItemId,
			orgId: "other-org",
		});
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.recorded).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it.each([
		[
			"a human executor",
			() => mocks.attempt.mockResolvedValue({ executorType: "human" }),
		],
		[
			"ambiguous or expired lease",
			() => mocks.authority.mockResolvedValue(null),
		],
	])("rejects %s without provider execution", async (_label, arrange) => {
		arrange();
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("rejects a malformed typed provider response", async () => {
		mocks.fetch.mockResolvedValue(Response.json({ ok: true }));
		await expect(inspectAttemptRepository(args())).rejects.toThrow(
			"Invalid repository inspection response",
		);
	});

	it("returns a typed conflict for a stale attempt before provider execution", async () => {
		mocks.attempt.mockRejectedValue(staleAttempt);
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("does not disguise unexpected storage failures as stale authority", async () => {
		const error = new Error("storage unavailable");
		mocks.attempt.mockRejectedValue(error);
		await expect(inspectAttemptRepository(args())).rejects.toBe(error);
	});
});

const laneAttempt = {
	id: attemptId,
	executorType: "external_agent",
	executorId: "agent-1",
	executorSessionId: "exec-session-1",
	externalSessionKey: "devin:lane-1",
};
const claim = {
	id: "inspection-1",
	expiresAt: "2999-01-01T00:00:00.000Z",
};
const observation = { ...claim, status: "reported", resultJson: validResult };

describe("lane repository inspection", () => {
	beforeEach(() => {
		mocks.attempt.mockResolvedValue(laneAttempt);
		mocks.recorded.mockResolvedValue(laneAttempt);
		mocks.requestInspection.mockResolvedValue(claim);
		mocks.getInspection.mockResolvedValue(observation);
	});

	it("rejects a claim the live-Attempt insert fence refused", async () => {
		mocks.requestInspection.mockResolvedValue(null);
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("rejects a stored observation when the Attempt went stale before it was read", async () => {
		mocks.attempt
			.mockResolvedValueOnce(laneAttempt)
			.mockRejectedValueOnce(staleAttempt);
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("reports a pending claim before the gateway limit and reuses it on retry", async () => {
		vi.useFakeTimers();
		try {
			mocks.getInspection.mockResolvedValue({ ...claim, status: "requested" });
			let refusal: unknown;
			void inspectAttemptRepository(args()).catch((error: unknown) => {
				refusal = error;
			});
			await vi.advanceTimersByTimeAsync(10_000);
			expect(refusal).toMatchObject({
				code: "CONFLICT",
				data: {
					reason: "inspection_pending",
					inspectionId: claim.id,
				},
			});

			mocks.findPending.mockResolvedValue(claim);
			mocks.getInspection.mockResolvedValue(observation);
			await expect(inspectAttemptRepository(args())).resolves.toEqual(
				validResult,
			);
			expect(mocks.requestInspection).toHaveBeenCalledExactlyOnceWith(
				"db",
				expect.objectContaining({
					...workScope,
					attemptId,
					operation: "diff",
					path: "src/index.ts",
				}),
			);
			expect(mocks.getInspection).toHaveBeenLastCalledWith("db", {
				...workScope,
				inspectionId: claim.id,
			});
			expect(mocks.recorded).toHaveBeenCalledWith("db", {
				...workScope,
				attemptId,
			});
			const fence = {
				...workScope,
				attemptId,
				executor: { type: "external_agent", id: "agent-1" },
				sessionId: "exec-session-1",
				externalSessionKey: "devin:lane-1",
			};
			expect(mocks.attempt).toHaveBeenNthCalledWith(1, "db", fence);
			expect(mocks.attempt).toHaveBeenLastCalledWith("db", fence);
			expect(mocks.fetch).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects a malformed stored observation", async () => {
		mocks.getInspection.mockResolvedValue({
			...observation,
			resultJson: { ok: true },
		});
		await expect(inspectAttemptRepository(args())).rejects.toThrow(
			"Invalid repository inspection response",
		);
	});
});

describe("Check probe of live Changes delivery", () => {
	const probeArgs = () =>
		({
			input: {
				id: workId,
				attemptId,
				checkWorkItemId: "33333333-3333-4333-8333-333333333333",
				checkAttemptId: "44444444-4444-4444-8444-444444444444",
			},
			context: { db: "db", organizationId: workScope.orgId },
		}) as never;

	beforeEach(() => {
		mocks.identity.mockResolvedValue({
			executor: { type: "external_agent", id: "check-agent", sessionId: "s-c" },
			external: null,
		});
		mocks.attempt.mockResolvedValue(laneAttempt);
	});

	it("returns counts and timing without paths or hashes", async () => {
		mocks.requestInspection.mockResolvedValue(claim);
		mocks.getInspection.mockResolvedValue({
			...observation,
			createdAt: "2026-09-22T00:00:00.000Z",
			reportedAt: "2026-09-22T00:00:02.000Z",
			resultJson: {
				...validResult,
				files: [
					{
						path: "secret/path.ts",
						status: "modified",
						rawStatus: "M",
						untracked: false,
					},
				],
			},
		});
		const out = await probeAttemptChanges(probeArgs());
		expect(out).toMatchObject({
			delivered: true,
			entryCount: 1,
			turnaroundMs: 2_000,
		});
		expect(JSON.stringify(out)).not.toContain("secret/path.ts");
		expect(JSON.stringify(out)).not.toContain(validResult.baselineSha);
	});

	it("refuses a session probing its own Attempt and non-agent callers", async () => {
		mocks.identity.mockResolvedValueOnce({
			executor: {
				type: "external_agent",
				id: laneAttempt.executorId,
				sessionId: laneAttempt.executorSessionId,
			},
			external: null,
		});
		await expect(probeAttemptChanges(probeArgs())).rejects.toThrow(
			/own Attempt/,
		);
		mocks.identity.mockResolvedValueOnce({
			executor: { type: "human", id: "u" },
			external: null,
		});
		await expect(probeAttemptChanges(probeArgs())).rejects.toThrow(
			/external-agent Check/,
		);
	});
});
