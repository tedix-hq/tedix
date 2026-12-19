import type { KernelGovernancePolicy } from "@tedix/api-contract/utils/kernel-write-approval";
import { createRouterClient } from "@orpc/server";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { userContext } from "../../test-context";
import { enqueueMessageRoute } from "./message-enqueue";
import {
	getRepoCommitApprovalStatusRoute,
	proposeCodemodeExecuteRoute,
	proposeRepoCommitRoute,
} from "./execution-proposals";

const effects = vi.hoisted(() => ({
	policy: vi.fn<() => Promise<KernelGovernancePolicy | null>>(async () => ({
		writeTier: { trustedTools: ["repo:repo_commit"] },
	})),
	grants: vi.fn(async () => ["repo:repo_commit"]),
	dispatch: vi.fn(),
	execute: vi.fn(),
}));
vi.mock("./governance-policy", async (original) => ({
	...(await original<typeof import("./governance-policy")>()),
	readOrgGovernancePolicy: effects.policy,
	readSessionWriteAllowlist: effects.grants,
}));
vi.mock("./delegation-runners", async (original) => ({
	...(await original<typeof import("./delegation-runners")>()),
	kernelDelegateRunner: effects.dispatch,
}));
vi.mock("../kernel/write-executor", async (original) => ({
	...(await original<typeof import("../kernel/write-executor")>()),
	executeApprovedKernelWrite: effects.execute,
}));

const ORG = "00000000-0000-4000-8000-000000000071";
const OTHER_ORG = "00000000-0000-4000-8000-000000000072";
const AT = "2026-01-01T00:00:00.000Z";
const repoInput = {
	tediId: "tedi-builder",
	orgId: ORG,
	conversationId: "home:test",
	owner: "fictional-team",
	repo: "example",
	baseRef: "a".repeat(40),
	revisionExpectation: {
		baseSha: "a".repeat(40),
		targetSha: null,
		exactTreeValidation: {
			version: "v1" as const,
			baseSha: "a".repeat(40),
			resultTreeSha: "b".repeat(40),
			orderedChangesDigest: "c".repeat(64),
			gateRecipeDigest: "d".repeat(64),
			processId: "repo-check-fixture",
			terminalEvidenceRef: "r2://fictional/repo-check-fixture/evidence.json",
			exitCode: 0 as const,
		},
	},
	branch: "feature/widget",
	message: "Add widget",
	openPr: false,
	changeSummary: {
		fileCount: 1,
		addedOrModified: ["src/widget.ts"],
		deleted: [],
		totalBytes: 10,
	},
	executionLedgerId: "execution",
	riskTier: "low" as const,
};
const codeInput = {
	tediId: "tedi-builder",
	orgId: ORG,
	conversationId: "home:test",
	sessionKey: "coding-session",
	executionId: "execution",
	codeHash: "b".repeat(64),
	approvalRequestId: "approval",
};
const durableInput = {
	...codeInput,
	executionMode: "durable_call" as const,
	homeRunId: "home-run",
	childRunId: "child-run",
	pendingSeq: 1,
	connector: "example",
	method: "update",
};

function fixture(service = true) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const writes: string[] = [];
	const DB = createD1Facade(sqlite, {
		onPrepare: (sql) => {
			if (/^\s*(insert|update|delete|replace)\b/i.test(sql)) writes.push(sql);
		},
	});
	const fetch = vi.fn(() => {
		throw new Error("Unexpected external call");
	});
	vi.stubGlobal("fetch", fetch);
	const context = userContext({
		organizationId: ORG,
		permissions: ["tedis:update"],
		headers: service ? { "X-Service-Binding": "true" } : {},
		env: { ENVIRONMENT: "test", DB } as CloudflareEnv,
	});
	const client = createRouterClient(
		{
			repo: proposeRepoCommitRoute,
			code: proposeCodemodeExecuteRoute,
			status: getRepoCommitApprovalStatusRoute,
			enqueue: enqueueMessageRoute,
		},
		{ context },
	);
	return { sqlite, context, client, writes, fetch };
}
function approval(f: ReturnType<typeof fixture>) {
	return f.sqlite
		.prepare("SELECT * FROM tedi_approval_requests")
		.get() as Record<string, unknown>;
}
function noExecution(f: ReturnType<typeof fixture>) {
	expect(effects.dispatch).not.toHaveBeenCalled();
	expect(effects.execute).not.toHaveBeenCalled();
	expect(f.fetch).not.toHaveBeenCalled();
}
function noEffects(f: ReturnType<typeof fixture>) {
	expect(f.writes).toEqual([]);
	noExecution(f);
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("proposal service boundary", () => {
	type Client = ReturnType<typeof fixture>["client"];
	it.each([
		["repo", (client: Client) => client.repo(repoInput)],
		["code", (client: Client) => client.code(codeInput)],
		[
			"status",
			(client: Client) =>
				client.status({
					approvalRequestId: "approval",
					tediId: repoInput.tediId,
				}),
		],
	] as const)(
		"refuses a direct user calling %s before any write or policy read",
		async (_route, call) => {
			const f = fixture(false);
			await expect(call(f.client)).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			expect(effects.policy).not.toHaveBeenCalled();
			expect(effects.grants).not.toHaveBeenCalled();
			noEffects(f);
		},
	);
	it("refuses worker dispatch by a user lacking tedis:update before ingress writes", async () => {
		const f = fixture(false);
		f.context.user!.permissions = ["os:run"];
		await expect(
			f.client.enqueue({
				content: "Review the widget",
				delegateToTediId: "tedi-builder",
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("tedis:update"),
		});
		noEffects(f);
	});
});

describe("repo proposal decisions", () => {
	it.each([
		["missing", undefined],
		[
			"wrong-base",
			{
				...repoInput.revisionExpectation.exactTreeValidation,
				baseSha: "e".repeat(40),
			},
		],
	] as const)(
		"rejects a %s exact-tree receipt before effects",
		async (_failure, exactTreeValidation) => {
			const f = fixture();
			await expect(
				f.client.repo({
					...repoInput,
					revisionExpectation: {
						...repoInput.revisionExpectation,
						exactTreeValidation,
					},
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			noEffects(f);
		},
	);
	it("auto-approves a trusted feature commit and persists the exact fingerprint without execution", async () => {
		const f = fixture();
		const fingerprint = "c".repeat(64);
		const result = await f.client.repo({
			...repoInput,
			changeFingerprint: fingerprint,
		});
		expect(result).toMatchObject({ status: "approved", autoResolved: true });
		const row = approval(f);
		expect(row).toMatchObject({
			id: result.approvalRequestId,
			status: "approved",
			org_id: ORG,
			tedi_id: repoInput.tediId,
		});
		expect(JSON.parse(String(row.payload))).toMatchObject({
			changeFingerprint: fingerprint,
			revisionExpectation: repoInput.revisionExpectation,
		});
		expect(
			f.sqlite
				.prepare("SELECT action FROM audit_delivery_outbox ORDER BY rowid")
				.all(),
		).toEqual([
			{ action: "approval.requested" },
			{ action: "approval.approved" },
		]);
		noExecution(f);
	});
	it("keeps a protected branch pending despite a forged low risk and session grant", async () => {
		const f = fixture();
		const result = await f.client.repo({ ...repoInput, branch: "main" });
		expect(result.status).toBe("pending");
		const row = approval(f);
		expect(row.status).toBe("pending");
		expect(JSON.parse(String(row.payload)).riskTier).toBe("high");
		noExecution(f);
	});
	it("leaves an untrusted feature commit pending", async () => {
		const f = fixture();
		effects.policy.mockResolvedValueOnce(null);
		effects.grants.mockResolvedValueOnce([]);
		expect(await f.client.repo(repoInput)).toMatchObject({ status: "pending" });
		noExecution(f);
	});
	it.each(["wrong-tedi", "wrong-kind", "missing"])(
		"does not disclose a status for %s",
		async (failure) => {
			const f = fixture();
			const proposed = await f.client.repo(repoInput);
			if (failure === "wrong-kind")
				f.sqlite.exec("UPDATE tedi_approval_requests SET payload = '{}'");
			f.writes.length = 0;
			await expect(
				f.client.status({
					approvalRequestId:
						failure === "missing" ? "absent" : proposed.approvalRequestId,
					tediId: failure === "wrong-tedi" ? "another-tedi" : repoInput.tediId,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			noEffects(f);
		},
	);
});

describe("Code Mode proposal identity and replay", () => {
	let f: ReturnType<typeof fixture>;
	let proposed: Awaited<ReturnType<typeof f.client.code>>;
	beforeEach(async () => {
		f = fixture();
		proposed = await f.client.code(codeInput);
		f.writes.length = 0;
	});

	it("parks arbitrary code and replays the pending approval without writes", async () => {
		expect(proposed).toEqual({
			approvalRequestId: codeInput.approvalRequestId,
			status: "pending",
		});
		expect(JSON.parse(String(approval(f).payload))).toMatchObject({
			riskTier: "high",
			executionId: codeInput.executionId,
			codeHash: codeInput.codeHash,
		});
		expect(await f.client.code(codeInput)).toEqual(proposed);
		noEffects(f);
	});
	it.each([
		["orgId", OTHER_ORG],
		["tediId", "another-tedi"],
		["executionId", "another-execution"],
		["codeHash", "e".repeat(64)],
	] as const)(
		"refuses replay with mismatched %s before any mutation",
		async (field, value) => {
			await expect(
				f.client.code({ ...codeInput, [field]: value }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			noEffects(f);
		},
	);
	it.each(["rejected", "expired", "cancelled"])(
		"does not revive an already %s approval",
		async (status) => {
			f.sqlite
				.prepare("UPDATE tedi_approval_requests SET status = ?")
				.run(status);
			await expect(f.client.code(codeInput)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			noEffects(f);
		},
	);
	it("returns an already approved execution without creating or executing it again", async () => {
		f.sqlite.exec("UPDATE tedi_approval_requests SET status = 'approved'");
		expect(await f.client.code(codeInput)).toEqual({
			approvalRequestId: codeInput.approvalRequestId,
			status: "approved",
		});
		noEffects(f);
	});
});

describe("durable Code Mode proposal admission", () => {
	let f: ReturnType<typeof fixture>;
	beforeEach(async () => {
		f = fixture();
		await f.context.db.insert(kernelRuntimeRuns).values({
			id: durableInput.homeRunId,
			organizationId: ORG,
			conversationId: durableInput.conversationId,
			status: "running",
			delegatedTediId: durableInput.tediId,
			childRunId: durableInput.childRunId,
			createdAt: AT,
			updatedAt: AT,
		});
		f.writes.length = 0;
	});

	it.each([
		["homeRunId", "another-home-run"],
		["orgId", OTHER_ORG],
		["tediId", "another-tedi"],
		["childRunId", "another-child-run"],
	] as const)(
		"refuses a durable call with mismatched %s before creating an approval",
		async (field, value) => {
			await expect(
				f.client.code({ ...durableInput, [field]: value }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			noEffects(f);
		},
	);
	it("parks a matching durable call on its existing Home run", async () => {
		const result = await f.client.code(durableInput);
		expect(result.status).toBe("pending");
		expect(
			f.sqlite
				.prepare("SELECT status, metadata FROM kernel_runtime_runs")
				.get(),
		).toMatchObject({
			status: "requires_approval",
			metadata: expect.stringContaining(
				`"approvalRequestId":"${result.approvalRequestId}"`,
			),
		});
		noExecution(f);
	});
});
