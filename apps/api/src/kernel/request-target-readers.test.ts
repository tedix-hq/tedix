import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { gitCommitAliases } from "@tedix/db/schema/git-commit-aliases";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import type { BaseContext } from "../rpc/orpc";
import {
	kernelAcceptanceReader,
	readConfiguredRepositoryDelivery,
} from "./request-target-readers";
const mocks = vi.hoisted(() => ({
	member: vi.fn(),
	access: vi.fn(),
	output: vi.fn(),
	workspace: vi.fn(),
	defaultCredential: vi.fn(),
}));
vi.mock("../services/default-connection-reference", async (original) => ({
	...(await original<
		typeof import("../services/default-connection-reference")
	>()),
	readDefaultRepositoryCredential: mocks.defaultCredential,
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.member,
}));
vi.mock("./conversation-access", () => ({
	resolveKernelConversationAccess: mocks.access,
}));
vi.mock("../services/workspace-output-storage-reads", () => ({
	getOsOutput: mocks.output,
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/os-workspaces/workspaces")
	>()),
	getOsWorkspace: mocks.workspace,
}));
const source = {
	organizationId: "org-example",
	ownerUserId: "user-ada",
	conversationId: "home-one",
};
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(schemaDdl(gitCommitAliases));
const context = { db: createDbClient(createD1Facade(sqlite)) } as BaseContext;
const sourceSha = "a".repeat(40);
const liveSha = "b".repeat(40);
const mainSha = "c".repeat(40);
const signed = "https://downloads.example.com/logs?signature=private";
const policy: KernelRequestPolicy = {
	version: 1,
	enabled: true,
	nextOwner: "kernel",
	retryMs: 1000,
	probeTimeoutMs: 1000,
	maxProbeAttempts: 3,
	runBudgetMs: 1000,
	repositoryTargets: [
		{
			id: "repo-one",
			repository: "example/product",
			shipRepository: "example/operations",
			workflowId: "ship.yml",
			surface: "app",
			liveManifestUrl: "https://app.example.com/build.json",
			maxAgeMs: 60_000,
		},
	],
};
const outputCheck = {
	kind: "os_output_revision" as const,
	outputId: "output-one",
	revisionId: "revision-one",
};
const delivery = (
	extra: { targetId?: string; sourceCommit?: string } = {},
) => ({
	kind: "repository_delivery" as const,
	targetId: "repo-one",
	surface: "app",
	commitSha: liveSha,
	...extra,
});

function shipRun() {
	return {
		id: 7,
		workflow_id: 42,
		path: ".github/workflows/ship.yml",
		repository: { full_name: "example/operations" },
		status: "completed",
		conclusion: "success",
		html_url: "https://github.com/example/operations/actions/runs/7",
		updated_at: new Date().toISOString(),
	};
}

/** Fictional GitHub and live manifest; `override` replaces any response by path. */
function providerFetch(
	override?: (path: string, compareIndex: number) => unknown,
) {
	let compares = 0;
	const paths: string[] = [];
	const fetchFn = vi.fn(async (url: string | URL | Request) => {
		const path = String(url);
		paths.push(path);
		const pair =
			/\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})\?per_page=1$/.exec(path);
		const changed = override?.(path, pair ? compares++ : -1);
		if (changed instanceof Response) return changed;
		if (changed !== undefined) return Response.json(changed);
		if (path.endsWith("/commits/main")) return Response.json({ sha: mainSha });
		if (path.endsWith("/actions/workflows/ship.yml"))
			return Response.json({ id: 42, path: ".github/workflows/ship.yml" });
		if (path.endsWith("/actions/runs/7")) return Response.json(shipRun());
		if (path.endsWith("build.json"))
			return Response.json({
				repository: "example/product",
				commitSha: liveSha,
				surface: "app",
				deploymentRunId: 7,
			});
		if (path.includes("/jobs?"))
			return Response.json({ jobs: [{ id: 9, conclusion: "success" }] });
		if (path.endsWith("/logs"))
			return new Response(`timestamp verified: app is live on ${liveSha}\n`);
		if (pair)
			return Response.json({
				status: pair[1] === pair[2] ? "identical" : "ahead",
				ahead_by: pair[1] === pair[2] ? 0 : 1,
				behind_by: 0,
				base_commit: { sha: pair[1] },
				merge_base_commit: { sha: pair[1] },
			});
		throw new Error("Unexpected provider request");
	});
	return { fetchFn: fetchFn as typeof fetch, calls: fetchFn.mock.calls, paths };
}

const readDelivery = (
	fetchFn: typeof fetch,
	check = delivery(),
	targetPolicy = policy,
) =>
	readConfiguredRepositoryDelivery(
		context,
		source.organizationId,
		targetPolicy,
		check,
		fetchFn,
	);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.member.mockResolvedValue({ status: "active" });
	mocks.access.mockResolvedValue({ allowed: true });
	mocks.output.mockResolvedValue({
		id: "output-one",
		status: "active",
		workspaceId: "workspace-one",
		currentRevisionId: "revision-one",
	});
	mocks.workspace.mockResolvedValue({
		id: "workspace-one",
		visibility: "private",
		ownerUserId: source.ownerUserId,
	});
});

describe("trusted request target readers", () => {
	it("reads actual OS state under the current tenant and private workspace ACL", async () => {
		const reader = kernelAcceptanceReader(context, source, policy);
		expect((await reader.readOutputRevision(outputCheck)).revisionId).toBe(
			"revision-one",
		);
		expect(mocks.output).toHaveBeenCalledWith(context.db, {
			organizationId: source.organizationId,
			outputId: outputCheck.outputId,
		});
		mocks.workspace.mockResolvedValue({
			id: "workspace-one",
			visibility: "private",
			ownerUserId: "user-other",
		});
		await expect(reader.readOutputRevision(outputCheck)).rejects.toThrow(
			"denied",
		);
	});
	it("rejects revoked membership and source conversation access before reading targets", async () => {
		const reader = kernelAcceptanceReader(context, source, policy);
		mocks.member.mockResolvedValue({ status: "inactive" });
		await expect(reader.readOutputRevision(outputCheck)).rejects.toThrow(
			"active member",
		);
		mocks.member.mockResolvedValue({ status: "active" });
		mocks.access.mockResolvedValue({ allowed: false });
		await expect(reader.readOutputRevision(outputCheck)).rejects.toThrow(
			"revoked",
		);
		expect(mocks.output).not.toHaveBeenCalled();
	});
	it("ties successful Ship logs to the exact product SHA and live deployment manifest", async () => {
		const reader = kernelAcceptanceReader(
			context,
			source,
			policy,
			providerFetch().fetchFn,
		);
		expect(await reader.readRepositoryDelivery(delivery())).toMatchObject({
			mainSha,
			shipSha: liveSha,
			liveSha,
			surface: "app",
			shipStatus: "success",
		});
	});
	it("does not accept an unconfigured target or generic healthy response as deployment proof", async () => {
		const fetchFn = vi.fn(async () =>
			Response.json({ healthy: true }),
		) as typeof fetch;
		const reader = kernelAcceptanceReader(context, source, policy, fetchFn);
		await expect(
			reader.readRepositoryDelivery(delivery({ targetId: "other" })),
		).rejects.toThrow("not configured");
		expect(fetchFn).not.toHaveBeenCalled();
		await expect(reader.readRepositoryDelivery(delivery())).rejects.toThrow();
	});
});

describe("configured source ancestry through actual live to current main", () => {
	it("verifies an ancestor using two exact configured compare pairs", async () => {
		const result = await readDelivery(
			providerFetch().fetchFn,
			delivery({ sourceCommit: sourceSha }),
		);
		expect(result.sourceAncestry).toEqual({
			sourceCommit: sourceSha,
			liveCommitSha: liveSha,
			mainCommitSha: mainSha,
		});
	});
	it.each([
		[
			"source diverged",
			0,
			{
				status: "diverged",
				ahead_by: 1,
				behind_by: 1,
				base_commit: { sha: sourceSha },
				merge_base_commit: { sha: "d".repeat(40) },
			},
		],
		[
			"behind",
			1,
			{
				status: "behind",
				ahead_by: 0,
				behind_by: 1,
				base_commit: { sha: liveSha },
				merge_base_commit: { sha: liveSha },
			},
		],
		["malformed", 0, { status: "ahead" }],
	])(
		"refuses %s instead of inferring push ancestry",
		async (_, index, body) => {
			const f = providerFetch((_path, compare) =>
				compare === index ? body : undefined,
			);
			await expect(
				readDelivery(f.fetchFn, delivery({ sourceCommit: sourceSha })),
			).rejects.toThrow(/source ancestry|Invalid input/);
			expect(
				f.paths.filter((path) => path.includes("/compare/")).length,
			).toBeLessThanOrEqual(2);
		},
	);
});

describe("exact managed Ship identity", () => {
	it.each([
		{ id: 8 },
		{ workflow_id: 99 },
		{ repository: { full_name: "other/operations" } },
		{ path: ".github/workflows/other.yml" },
		{ conclusion: "failure" },
		{ updated_at: new Date(Date.now() - 120000).toISOString() },
	])("refuses a mismatched or stale exact run", async (change) => {
		const f = providerFetch((path) =>
			path.endsWith("/actions/runs/7")
				? { ...shipRun(), ...change }
				: undefined,
		);
		await expect(readDelivery(f.fetchFn)).rejects.toThrow();
		expect(f.paths.some((path) => path.includes("/jobs?"))).toBe(false);
	});
});

describe("private GitHub logs download", () => {
	const selectedPolicy: KernelRequestPolicy = {
		...policy,
		repositoryTargets: policy.repositoryTargets.map((target) => ({
			...target,
			defaultTenantCredential: {
				organizationId: source.organizationId,
				providerId: "github-pat-key",
				scope: "tenant",
				accountRevisionDigest: "a".repeat(64),
			},
		})),
	};
	const redirectTo = (location: string) =>
		new Response(null, { status: 302, headers: { Location: location } });
	it("uses the PAT only for GitHub and downloads the signed receipt without headers", async () => {
		mocks.defaultCredential.mockResolvedValue("fictional-pat");
		const f = providerFetch((path) =>
			path.endsWith("/logs")
				? redirectTo(signed)
				: path === signed
					? new Response(`verified: app is live on ${liveSha}`)
					: undefined,
		);
		await readDelivery(f.fetchFn, delivery(), selectedPolicy);
		const download = f.calls.find((call) => String(call[0]) === signed)!;
		expect(download[1]?.headers).toBeUndefined();
		expect(download[1]?.redirect).toBe("manual");
		const api = f.calls.find((call) => String(call[0]).endsWith("/logs"))!;
		expect(new Headers(api[1]?.headers).get("Authorization")).toBe(
			"Bearer fictional-pat",
		);
	});
	it.each([
		["unsafe", "https://127.0.0.1/logs"],
		["redirect", signed],
	])("fails closed on %s signed download", async (_, location) => {
		const f = providerFetch((path) =>
			path.endsWith("/logs") && path.startsWith("https://api.github.com/")
				? redirectTo(location)
				: path === signed
					? redirectTo("https://other.example.com/logs")
					: undefined,
		);
		await expect(readDelivery(f.fetchFn)).rejects.toThrow();
		expect(
			f.paths.some(
				(path) =>
					path.startsWith("https://127.0.0.1") ||
					path.startsWith("https://other.example.com"),
			),
		).toBe(false);
	});
	it("redacts a signed URL from a downstream streamed-body error", async () => {
		const f = providerFetch((path) =>
			path.endsWith("/logs")
				? redirectTo(signed)
				: path === signed
					? new Response(
							new ReadableStream({
								start(controller) {
									controller.error(new Error(`Transport failed at ${signed}`));
								},
							}),
						)
					: undefined,
		);
		await expect(readDelivery(f.fetchFn)).rejects.toThrow(
			"Managed Ship log download unavailable",
		);
	});
	it("does not call GitHub after live credential verification fails", async () => {
		mocks.defaultCredential.mockRejectedValue(
			new Error("Default connection revision changed or unavailable"),
		);
		const fetchFn = vi.fn();
		await expect(
			readDelivery(fetchFn, delivery(), selectedPolicy),
		).rejects.toThrow("revision changed");
		expect(fetchFn).not.toHaveBeenCalled();
	});
});
