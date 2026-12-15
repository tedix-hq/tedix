import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	author: vi.fn(),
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
vi.mock("./work-item-attempts", () => ({
	resolveAttemptIdentity: mocks.identity,
}));

vi.mock("./policy-helpers", async (original) => ({
	...(await original<Record<string, unknown>>()),
	assertWorkItemAccess: mocks.access,
	requireOwnerAdminWorkItemAuthor: mocks.author,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.attempt,
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", () => ({
	getRecordedWorkItemAttempt: mocks.recorded,
}));
vi.mock("@tedix/db/queries/workstation-lease-bundle", () => ({
	getWorkstationInspectionAuthority: mocks.authority,
}));
vi.mock("@tedix/db/queries/tedis", () => ({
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

function args() {
	return {
		input: {
			id: "11111111-1111-4111-8111-111111111111",
			attemptId: "22222222-2222-4222-8222-222222222222",
			operation: "diff" as const,
			path: "src/index.ts",
		},
		context: {
			db: "db",
			user: { id: "owner-1" },
			userRole: "owner",
			env: { TEDI_SERVICE: { fetch: mocks.fetch } },
		},
	} as never;
}

describe("OS repository inspection proxy", () => {
	beforeEach(() => {
		mocks.access
			.mockReset()
			.mockResolvedValue({ id: "work-1", orgId: "org-1" });
		mocks.author.mockReset().mockResolvedValue("owner-1");
		mocks.attempt.mockReset().mockResolvedValue({
			id: "attempt-1",
			executorType: "tedi",
			executorId: "tedi-1",
		});
		mocks.recorded.mockReset().mockResolvedValue({
			id: "attempt-1",
			executorType: "tedi",
			executorId: "tedi-1",
			executorSessionId: null,
			externalSessionKey: null,
		});
		mocks.tedi.mockReset().mockResolvedValue({ id: "tedi-1", slug: "cto" });
		mocks.authority.mockReset().mockResolvedValue({
			workstation: { id: "ws-1" },
			workstationLease: { id: "lease-1", bodyGenerationId: "generation-1" },
		});
		mocks.fetch.mockReset().mockResolvedValue(Response.json(validResult));
	});

	it("forwards only server-derived tenant, lease, Work and generation authority", async () => {
		await expect(inspectAttemptRepository(args())).resolves.toEqual(
			validResult,
		);
		const request = mocks.fetch.mock.calls[0]![0] as Request;
		expect(request.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(request.headers.get("X-Tedix-Tedi-Id")).toBe("tedi-1");
		expect(await request.json()).toMatchObject({
			leaseId: "lease-1",
			workItemId: "work-1",
			generationId: "generation-1",
		});
	});

	it.each(["status", "diff", "read"])(
		"denies an ordinary same-org reader before %s reaches the provider",
		async (operation) => {
			mocks.author.mockRejectedValue(new Error("owner/admin required"));
			const request = args() as Parameters<typeof inspectAttemptRepository>[0];
			request.input.operation = operation as typeof request.input.operation;
			if (operation === "read") request.input.path = ".env";
			if (operation === "diff") request.input.path = "secrets.txt";
			await expect(inspectAttemptRepository(request)).rejects.toThrow(
				"owner/admin required",
			);
			expect(mocks.attempt).not.toHaveBeenCalled();
			expect(mocks.fetch).not.toHaveBeenCalled();
		},
	);

	it("denies an owner without explicit secrets authority before provider execution", async () => {
		const request = args() as Parameters<typeof inspectAttemptRepository>[0];
		request.context.userRole = "member";
		await expect(inspectAttemptRepository(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.attempt).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("denies a machine principal despite broad read scopes", async () => {
		mocks.author.mockRejectedValue(new Error("human membership required"));
		const request = args() as Parameters<typeof inspectAttemptRepository>[0];
		request.context.user = undefined;
		await expect(inspectAttemptRepository(request)).rejects.toThrow(
			"human membership required",
		);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it.each([
		[
			"wrong organization access",
			() => mocks.access.mockRejectedValue(new Error("denied")),
		],
		[
			"wrong attempt",
			() => mocks.attempt.mockRejectedValue(new Error("not active")),
		],
		[
			"wrong executor",
			() => mocks.attempt.mockResolvedValue({ executorType: "service" }),
		],
		[
			"ambiguous or expired lease",
			() => mocks.authority.mockResolvedValue(null),
		],
	])("rejects %s without provider execution", async (_label, arrange) => {
		arrange();
		await expect(inspectAttemptRepository(args())).rejects.toThrow();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("rejects a malformed typed provider response", async () => {
		mocks.fetch.mockResolvedValue(Response.json({ ok: true }));
		await expect(inspectAttemptRepository(args())).rejects.toThrow(
			"Invalid repository inspection response",
		);
	});

	it("returns a typed conflict for a stale attempt before provider execution", async () => {
		mocks.attempt.mockRejectedValue(
			Object.assign(new Error("Attempt is no longer authoritative"), {
				name: "WorkFactoryError",
				code: "STALE_ATTEMPT",
			}),
		);
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Attempt is no longer authoritative",
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("does not disguise unexpected storage failures as stale authority", async () => {
		const error = new Error("storage unavailable");
		mocks.attempt.mockRejectedValue(error);
		await expect(inspectAttemptRepository(args())).rejects.toBe(error);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
});

describe("lane repository inspection", () => {
	const laneAttempt = {
		id: "attempt-1",
		executorType: "external_agent",
		executorId: "agent-1",
		executorSessionId: "exec-session-1",
		externalSessionKey: "devin:lane-1",
		metadata: { machineName: "runner-1" },
	};
	const claim = {
		id: "inspection-1",
		expiresAt: "2999-01-01T00:00:00.000Z",
	};

	beforeEach(() => {
		mocks.attempt.mockReset().mockResolvedValue(laneAttempt);
		mocks.recorded.mockReset().mockResolvedValue(laneAttempt);
		mocks.findPending.mockReset().mockResolvedValue(null);
		mocks.requestInspection.mockReset().mockResolvedValue(claim);
		mocks.getInspection.mockReset().mockResolvedValue({
			status: "reported",
			resultJson: validResult,
			expiresAt: claim.expiresAt,
		});
	});

	it("returns the stored observation only under the live Attempt fence", async () => {
		await expect(inspectAttemptRepository(args())).resolves.toEqual(
			validResult,
		);
		expect(mocks.fetch).not.toHaveBeenCalled();
		expect(mocks.requestInspection).toHaveBeenCalledWith(
			"db",
			expect.objectContaining({
				orgId: "org-1",
				workItemId: "work-1",
				attemptId: "attempt-1",
				operation: "diff",
				path: "src/index.ts",
			}),
		);
		const reverify = mocks.attempt.mock.calls[1]![1] as Record<string, unknown>;
		expect(reverify).toMatchObject({
			attemptId: "attempt-1",
			executor: { type: "external_agent", id: "agent-1" },
			sessionId: "exec-session-1",
			externalSessionKey: "devin:lane-1",
		});
	});

	it("fences the viewer lookup to the Attempt's recorded session binding", async () => {
		await expect(inspectAttemptRepository(args())).resolves.toEqual(
			validResult,
		);
		expect(mocks.recorded).toHaveBeenCalledWith("db", {
			orgId: "org-1",
			workItemId: "work-1",
			attemptId: "22222222-2222-4222-8222-222222222222",
		});
		const lookup = mocks.attempt.mock.calls[0]![1] as Record<string, unknown>;
		expect(lookup).toMatchObject({
			attemptId: "22222222-2222-4222-8222-222222222222",
			executor: { type: "external_agent", id: "agent-1" },
			sessionId: "exec-session-1",
			externalSessionKey: "devin:lane-1",
		});
	});

	it("rejects the viewer lookup when the recorded Attempt is stale", async () => {
		mocks.attempt.mockReset().mockRejectedValue(
			Object.assign(new Error("Attempt is no longer authoritative"), {
				name: "WorkFactoryError",
				code: "STALE_ATTEMPT",
			}),
		);
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Attempt is no longer authoritative",
		});
		expect(mocks.requestInspection).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("rejects a claim the live-Attempt insert fence refused", async () => {
		mocks.requestInspection.mockResolvedValue(null);
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("rejects a stored observation when the Attempt went stale before it was read", async () => {
		mocks.attempt.mockResolvedValueOnce(laneAttempt).mockRejectedValueOnce(
			Object.assign(new Error("Attempt is no longer authoritative"), {
				name: "WorkFactoryError",
				code: "STALE_ATTEMPT",
			}),
		);
		await expect(inspectAttemptRepository(args())).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Attempt is no longer authoritative",
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("serves a retry the answer its earlier timed-out call asked for", async () => {
		mocks.findPending.mockResolvedValue({ ...claim, status: "reported" });
		await expect(inspectAttemptRepository(args())).resolves.toEqual(
			validResult,
		);
		expect(mocks.requestInspection).not.toHaveBeenCalled();
		expect(mocks.getInspection).toHaveBeenCalledWith(
			"db",
			expect.objectContaining({ inspectionId: "inspection-1" }),
		);
	});

	it("reports an unanswered claim as pending before the gateway limit", async () => {
		vi.useFakeTimers();
		try {
			mocks.getInspection.mockResolvedValue({
				id: "inspection-1",
				status: "requested",
				resultJson: null,
				expiresAt: claim.expiresAt,
			});
			let error: unknown;
			void inspectAttemptRepository(args()).catch((caught) => {
				error = caught;
			});
			await vi.advanceTimersByTimeAsync(10_000);
			expect(error).toMatchObject({
				code: "CONFLICT",
				data: {
					reason: "inspection_pending",
					inspectionId: "inspection-1",
					retryAfterMs: 3_000,
				},
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects a malformed stored observation", async () => {
		mocks.getInspection.mockResolvedValue({
			status: "reported",
			resultJson: { ok: true },
			expiresAt: claim.expiresAt,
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
				id: "11111111-1111-4111-8111-111111111111",
				attemptId: "22222222-2222-4222-8222-222222222222",
				checkWorkItemId: "33333333-3333-4333-8333-333333333333",
				checkAttemptId: "44444444-4444-4444-8444-444444444444",
			},
			context: { db: "db", env: {} },
		}) as never;

	beforeEach(() => {
		mocks.access
			.mockReset()
			.mockResolvedValue({ id: "work-1", orgId: "org-1" });
		mocks.recorded.mockReset().mockResolvedValue(null);
		mocks.findPending.mockReset().mockResolvedValue(null);
		mocks.identity.mockReset().mockResolvedValue({
			executor: { type: "external_agent", id: "check-agent", sessionId: "s-c" },
			external: null,
		});
		mocks.attempt.mockReset().mockResolvedValue({
			id: "attempt-1",
			executorType: "external_agent",
			executorId: "lane-agent",
			executorSessionId: "s-lane",
		});
		const row = {
			id: "insp-1",
			status: "reported",
			createdAt: new Date().toISOString(),
			reportedAt: new Date(Date.now() + 2_000).toISOString(),
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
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
				entryCount: 1,
			},
		};
		mocks.requestInspection.mockReset().mockResolvedValue(row);
		mocks.getInspection.mockReset().mockResolvedValue(row);
	});

	it("returns counts and timing without paths or hashes", async () => {
		const out = await probeAttemptChanges(probeArgs());
		expect(out).toMatchObject({ delivered: true, entryCount: 1 });
		expect(JSON.stringify(out)).not.toContain("secret/path.ts");
		expect(JSON.stringify(out)).not.toContain("a".repeat(40));
	});

	it("refuses a session probing its own Attempt and non-agent callers", async () => {
		mocks.identity.mockResolvedValueOnce({
			executor: {
				type: "external_agent",
				id: "lane-agent",
				sessionId: "s-lane",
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
