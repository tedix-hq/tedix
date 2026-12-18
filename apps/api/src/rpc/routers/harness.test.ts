import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { createDbClient } from "@tedix/db/client";
import { auditEvents } from "@tedix/db/schema/audit-events";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "@tedix/db/schema/control-plane";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
} from "@tedix/db/schema/deletion-inventory";
import {
	harnessEvalResults,
	harnessEvalRuns,
	harnessSubjectTraceBundles,
	harnessVersions,
	traceBundles,
} from "@tedix/db/schema/harness-versions";
import { organizations } from "@tedix/db/schema/organizations";
import {
	osGadgetCode,
	osGadgetCodeBlobs,
} from "@tedix/db/schema/os-workspaces";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { env } from "cloudflare:workers";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { harnessContractRouter } from "./harness";
import {
	canAccessHarnessKernelSubject,
	harnessVersionBelongsToTedi,
} from "./harness-access";
import { stampHarnessEvalRecorder } from "./harness-eval";
import { KERNEL_TRACE_BUNDLE_FILE_NAMES } from "./kernel/kernel-trace-bundle-writer";
import { readOsGadgetCode } from "../../services/gadget-code-archive";
import { deleteConversationHarnessSubjectTraceBundleArchives } from "../../services/harness-subject-trace-bundle-archive";
import { osGadgetCodeSha256 } from "@tedix/db/queries/os-workspaces/gadget-code";

const targetTedi = { id: "tedi-target", organizationId: "org-target" };
const context = (overrides: Partial<BaseContext>): BaseContext =>
	overrides as BaseContext;

function routeFixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			organizations,
			runtimeProfiles,
			policyPacks,
			workspaceTemplateSets,
			tedis,
			harnessVersions,
			harnessEvalResults,
			harnessEvalRuns,
			harnessSubjectTraceBundles,
			traceBundles,
			osGadgetCode,
			osGadgetCodeBlobs,
			auditEvents,
			organizationStorageDeletions,
			organizationStorageWrites,
		),
	);
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-target', 'Target', 'target'), ('org-other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-target', 'org-target', 'Target', 'target'),
			('tedi-peer', 'org-target', 'Peer', 'peer'),
			('tedi-other', 'org-other', 'Other', 'other');
		INSERT INTO harness_versions (id, tedi_id, org_id, version, created_at) VALUES
			('hv-target', 'tedi-target', 'org-target', '1', '2026-09-22T00:00:00.000Z'),
			('hv-peer', 'tedi-peer', 'org-target', '1', '2026-09-22T00:00:00.000Z'),
			('hv-other', 'tedi-other', 'org-other', '1', '2026-09-22T00:00:00.000Z');
	`);
	const db = createDbClient(createD1Facade(sqlite)) as BaseContext["db"];
	const userContext = context({
		authType: "user",
		db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-target",
		url: new URL("https://api.test/rpc/harness"),
		user: {
			aud: "test",
			dct: "tenant",
			exp: 2,
			iat: 1,
			iss: "https://auth.test",
			permissions: ["tedis:read", "tedis:update"],
			roles: [],
			sub: "user-1",
		},
	});
	return { sqlite, db, userContext };
}

const evalResultInput = {
	id: "result-1",
	harnessVersionId: "hv-target",
	tediId: "tedi-target",
	orgId: "org-other",
	score: 1,
	gates: { success: true },
	passed: true,
	lane: "validation",
	taskSetId: "tasks-1",
	createdAt: "2026-09-22T00:00:00.000Z",
};

describe("harnessVersionBelongsToTedi", () => {
	test("binds versions to the exact tedi and canonical organization", () => {
		expect(
			harnessVersionBelongsToTedi(targetTedi, {
				tediId: "tedi-target",
				orgId: "org-target",
			}),
		).toBe(true);
		expect(
			harnessVersionBelongsToTedi(targetTedi, {
				tediId: "other-tedi",
				orgId: "org-target",
			}),
		).toBe(false);
		expect(
			harnessVersionBelongsToTedi(targetTedi, {
				tediId: "tedi-target",
				orgId: "org-other",
			}),
		).toBe(false);
	});

	test("accepts legacy null-org versions only through their canonical tedi", () => {
		expect(
			harnessVersionBelongsToTedi(targetTedi, {
				tediId: "tedi-target",
				orgId: null,
			}),
		).toBe(true);
		expect(
			harnessVersionBelongsToTedi(targetTedi, {
				tediId: "other-tedi",
				orgId: null,
			}),
		).toBe(false);
	});
});

describe("stampHarnessEvalRecorder", () => {
	test("overwrites caller provenance and trusts stable owner or runner principals", () => {
		expect(
			stampHarnessEvalRecorder(
				context({
					authType: "apikey",
					apiKey: {
						id: "key-1",
						organizationId: "org-target",
						name: "eval runner",
					},
				}),
				{
					recordedByPrincipalType: "user",
					recordedByPrincipalId: "forged-user",
					trustedForEarnedDelegation: false,
				},
			),
		).toMatchObject({
			recordedByPrincipalType: "api_key",
			recordedByPrincipalId: "key-1",
			trustedForEarnedDelegation: true,
		});
	});

	test("marks tedi and forwarded external-agent recorders as untrusted", () => {
		expect(
			stampHarnessEvalRecorder(
				context({
					authType: "service-binding",
					tediId: "tedi-target",
					serviceAccount: { clientId: "api-worker" },
				}),
				{ trustedForEarnedDelegation: true },
			),
		).toMatchObject({
			recordedByPrincipalType: "tedi",
			recordedByPrincipalId: "tedi-target",
			trustedForEarnedDelegation: false,
		});
		expect(
			stampHarnessEvalRecorder(
				context({
					authType: "service-binding",
					externalAgentPrincipalId: "agent-1",
					serviceAccount: { clientId: "mcp-worker" },
				}),
				undefined,
			),
		).toMatchObject({
			recordedByPrincipalType: "external_agent",
			recordedByPrincipalId: "agent-1",
			trustedForEarnedDelegation: false,
		});
	});
});

describe("canAccessHarnessKernelSubject", () => {
	test("allows org-scoped callers to read their own kernel subject", () => {
		expect(
			canAccessHarnessKernelSubject(context({ organizationId: "org-1" })),
		).toEqual({
			subjectKind: "kernel",
			subjectId: "kernel:org-1",
		});
	});

	test("rejects callers without organization context", () => {
		expect(canAccessHarnessKernelSubject(context({}))).toBeNull();
	});
});

describe("harness RPC route registration", () => {
	test.each(["readKernelTraceBundleFile", "deleteKernelTraceBundle"])(
		"registers and protects the platform trace endpoint %s",
		async (route) => {
			const handler = new RPCHandler({ harness: harnessContractRouter });
			const result = await handler.handle(
				new Request(`https://api.test/rpc/harness/${route}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						json: {
							organizationId: "0f0f0f0f-0000-4000-8000-000000000001",
							runId: "run-1",
							fileName: "manifest.json",
							reason: "retention expiry",
						},
					}),
				}),
				{ prefix: "/rpc", context: {} },
			);

			expect(result.matched).toBe(true);
			expect(result.response?.status).not.toBe(404);
			expect(result.response?.status).toBeGreaterThanOrEqual(400);
		},
	);
});

test("lists recent kernel trace metadata and archive sizes for the caller's organization admin", async () => {
	const { sqlite, userContext } = routeFixture();
	onTestFinished(() => sqlite.close());
	const prefix = "kernel/org-target/harness/runs/recent/";
	sqlite.exec(`
		INSERT INTO harness_subject_trace_bundles (
			id, subject_kind, subject_id, run_id, harness_version_id, created_at, bundle_uri, outcome, summary
		) VALUES
			('recent', 'kernel', 'kernel:org-target', 'recent', 'version', '2026-09-24', 'r2://traces/${prefix}', 'success', 'Evidence body'),
			('other', 'kernel', 'kernel:org-other', 'other', 'version', '2026-09-25', NULL, 'success', NULL),
			('older', 'kernel', 'kernel:org-target', 'older', 'version', '2026-09-23', NULL, 'failure', NULL);
	`);
	const list = vi.fn(async () => ({
		objects: KERNEL_TRACE_BUNDLE_FILE_NAMES.map((name) => ({
			key: `${prefix}${name}`,
			size: 3,
		})),
	}));
	const clientFor = (userRole: "admin" | "member") =>
		createRouterClient(harnessContractRouter, {
			context: {
				...userContext,
				userRole,
				env: {
					...userContext.env,
					TEDI_R2_BUCKET_NAME: "traces",
					TEDI_R2_BUCKET: { list } as unknown as R2Bucket,
				},
			},
		});
	await expect(
		clientFor("member").listKernelTraceBundles({ includeSize: true }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(list).not.toHaveBeenCalled();

	const { bundles } = await clientFor("admin").listKernelTraceBundles({
		includeSize: true,
	});
	expect(bundles).toMatchObject([
		{
			runId: "recent",
			createdAt: "2026-09-24",
			outcome: "success",
			sizeBytes: 18,
		},
		{ runId: "older", outcome: "failure", sizeBytes: null },
	]);
	expect(bundles[0]).not.toHaveProperty("summary");
	expect(bundles[0]).not.toHaveProperty("bundleUri");
	expect(list).toHaveBeenCalledExactlyOnceWith({ prefix, limit: 6 });
});

describe("harness RPC ownership effects", () => {
	test.each([
		"recordEvalResult",
		"recordEvalRun",
		"recordTraceBundle",
		"getEvalSummaryForVersion",
	] as const)(
		"rejects a same-org version belonging to another tedi in %s",
		async (route) => {
			const { userContext } = routeFixture();
			const client = createRouterClient(harnessContractRouter, {
				context: userContext,
			});
			const inputs = {
				recordEvalResult: { ...evalResultInput, harnessVersionId: "hv-peer" },
				recordEvalRun: {
					id: "run-1",
					harnessVersionId: "hv-peer",
					tediId: "tedi-target",
					orgId: "org-target",
					lane: "validation",
					taskSetId: "tasks-1",
					total: 1,
					passed: 1,
					failed: 0,
					meanScore: 1,
					eligible: true,
					createdAt: "2026-09-22T00:00:00.000Z",
				},
				recordTraceBundle: {
					id: "bundle-1",
					tediId: "tedi-target",
					orgId: "org-target",
					runId: "run-1",
					harnessVersionId: "hv-peer",
					createdAt: "2026-09-22T00:00:00.000Z",
				},
				getEvalSummaryForVersion: {
					tediId: "tedi-target",
					harnessVersionId: "hv-peer",
				},
			};
			await expect(
				(client[route] as (input: never) => Promise<unknown>)(
					inputs[route] as never,
				),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	test("rejects ensureActiveHarnessVersion stamped with another organization", async () => {
		const { userContext, sqlite } = routeFixture();
		onTestFinished(() => sqlite.close());
		const client = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		await expect(
			client.ensureActiveHarnessVersion({
				tediId: "tedi-target",
				orgId: "org-other",
				components: { directives: "h1" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			sqlite
				.prepare("SELECT COUNT(*) AS n FROM harness_versions WHERE tedi_id = ?")
				.get("tedi-target"),
		).toEqual({ n: 1 });

		const { version } = await client.ensureActiveHarnessVersion({
			tediId: "tedi-target",
			components: { directives: "h1" },
		});
		expect(version.orgId).toBe("org-target");
	});

	test("forces the canonical organization on an accepted eval result", async () => {
		const { userContext, sqlite } = routeFixture();
		const client = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		const response = await client.recordEvalResult(evalResultInput);
		expect(response.result.orgId).toBe("org-target");
		expect(
			sqlite.prepare("SELECT org_id FROM harness_eval_results").get(),
		).toEqual({ org_id: "org-target" });
	});

	test("allows a platform principal to write a matching cross-org tuple", async () => {
		const { db, sqlite } = routeFixture();
		const client = createRouterClient(harnessContractRouter, {
			context: context({
				authType: "apikey",
				db,
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				headers: new Headers(),
				organizationId: "org-target",
				url: new URL("https://api.test/rpc/harness"),
				apiKey: {
					id: "platform-key",
					name: "platform",
					organizationId: "org-target",
					scopes: ["platform:admin", "tedis:write"],
				},
			}),
		});
		await client.recordEvalResult({
			...evalResultInput,
			id: "result-other",
			tediId: "tedi-other",
			harnessVersionId: "hv-other",
		});
		expect(
			sqlite
				.prepare(
					"SELECT org_id FROM harness_eval_results WHERE id = 'result-other'",
				)
				.get(),
		).toEqual({ org_id: "org-other" });
	});

	test("does not stamp an unpersisted score from a conflicting eval-run retry", async () => {
		const { userContext, sqlite } = routeFixture();
		const client = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		const run = {
			id: "run-retry",
			harnessVersionId: "hv-target",
			tediId: "tedi-target",
			orgId: "org-target",
			lane: "validation",
			taskSetId: "tasks-1",
			total: 1,
			passed: 1,
			failed: 0,
			meanScore: 1,
			eligible: true,
			createdAt: "2026-09-22T00:00:00.000Z",
		};
		await client.recordEvalRun(run);
		await expect(
			client.recordEvalRun({ ...run, meanScore: 0.01 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const row = sqlite
			.prepare(
				"SELECT mean_score, metadata FROM harness_eval_runs WHERE id = 'run-retry'",
			)
			.get() as { mean_score: number; metadata: string };
		expect(row.mean_score).toBe(1);
		const version = sqlite
			.prepare("SELECT metadata FROM harness_versions WHERE id = 'hv-target'")
			.get() as { metadata: string };
		expect(JSON.parse(version.metadata)).toMatchObject({
			latestEval: { meanScore: 1 },
		});
	});

	test("rejects a trace id collision without changing the existing peer bundle", async () => {
		const { userContext, sqlite } = routeFixture();
		const client = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		await client.recordTraceBundle({
			id: "shared-bundle",
			tediId: "tedi-peer",
			orgId: "org-target",
			runId: "peer-run",
			harnessVersionId: "hv-peer",
			artifactIds: ["peer-artifact"],
			createdAt: "2026-09-22T00:00:00.000Z",
		});
		await expect(
			client.recordTraceBundle({
				id: "shared-bundle",
				tediId: "tedi-target",
				orgId: "org-target",
				runId: "target-run",
				harnessVersionId: "hv-target",
				artifactIds: ["target-artifact"],
				createdAt: "2026-09-22T00:00:00.000Z",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			sqlite
				.prepare(
					"SELECT tedi_id, artifact_ids FROM trace_bundles WHERE id = 'shared-bundle'",
				)
				.get(),
		).toEqual({ tedi_id: "tedi-peer", artifact_ids: '["peer-artifact"]' });
	});

	test("indexes verified terminal R2 bytes by original ID and preserves tenant and proof lookups", async () => {
		const { userContext, sqlite } = routeFixture();
		const previousDb = env.DB;
		Object.assign(env, { DB: createD1Facade(sqlite) });
		onTestFinished(() => {
			Object.assign(env, { DB: previousDb });
			sqlite.close();
		});

		const objects = new Map<string, Uint8Array<ArrayBuffer>>();
		const get = vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body
				? {
						size: body.byteLength,
						arrayBuffer: async () => body.slice().buffer,
					}
				: null;
		});
		const put = vi.fn(async (key: string, body: Uint8Array<ArrayBuffer>) => {
			objects.set(key, body.slice());
		});
		userContext.env.TEDI_R2_BUCKET = { put, get } as unknown as R2Bucket;
		const owner = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		const foreign = createRouterClient(harnessContractRouter, {
			context: { ...userContext, organizationId: "org-other" },
		});
		const operator = createRouterClient(harnessContractRouter, {
			context: {
				...userContext,
				authType: "apikey",
				user: undefined,
				apiKey: {
					id: "archive-operator",
					name: "Archive operator",
					organizationId: "org-target",
					scopes: ["platform:admin"],
				},
			},
		});
		const listInput = {
			bundleId: "terminal-fixture",
			tediId: "tedi-target",
		};
		const scope = { ...listInput, organizationId: "org-target" };
		const fixture = {
			id: scope.bundleId,
			tediId: scope.tediId,
			orgId: "org-target",
			runId: "fixture-run",
			harnessVersionId: "hv-target",
			createdAt: "2026-09-22T00:00:00.000Z",
			outcome: "success" as const,
			summary: "Résumé\n東京",
			metadata: { excerpt: ["☺", null] },
			eventIds: ["event-1"],
			rationaleRecordIds: ["rationale-1"],
			artifactIds: ["artifact-1"],
			evalResultId: "eval-1",
			bundleUri: "r2://evidence/fixture-run",
		};
		const selectPointer = sqlite.prepare(
			"SELECT archive_body_sha256 FROM trace_bundles WHERE id = ?",
		);
		await owner.recordTraceBundle(fixture);
		await expect(owner.archiveTraceBundleBody(scope)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			operator.archiveTraceBundleBody({
				...scope,
				organizationId: "org-other",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(get).not.toHaveBeenCalled();

		put.mockImplementationOnce(async (key, body) => {
			const corrupt = body.slice();
			corrupt[0] ^= 1;
			objects.set(key, corrupt);
		});
		await expect(operator.archiveTraceBundleBody(scope)).rejects.toThrow(
			"digest mismatch",
		);
		expect(selectPointer.get(scope.bundleId)).toEqual({
			archive_body_sha256: null,
		});
		objects.clear();

		const expectedBytes = new TextEncoder().encode(
			JSON.stringify({
				bundleId: scope.bundleId,
				metadata: fixture.metadata,
				summary: fixture.summary,
				tediId: scope.tediId,
			}),
		);
		const sha256 = await sha256Hex(expectedBytes);
		const key = `trace-bundle-bodies/v1/org-target/tedi-target/${sha256}.json`;
		const receipt = await operator.archiveTraceBundleBody(scope);
		expect(receipt).toEqual({
			bundleId: scope.bundleId,
			sha256,
			bytes: expectedBytes.byteLength,
		});
		expect(objects.get(key)).toEqual(expectedBytes);
		expect(selectPointer.get(scope.bundleId)).toEqual({
			archive_body_sha256: sha256,
		});

		get.mockClear();
		await expect(foreign.listTraceBundles(listInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			foreign.listTraceBundles({ ...listInput, tediId: "tedi-other" }),
		).resolves.toEqual({ bundles: [] });
		expect(get).not.toHaveBeenCalled();
		await expect(owner.listTraceBundles(listInput)).resolves.toMatchObject({
			bundles: [fixture],
		});
		expect(get).not.toHaveBeenCalled();
		const pilotEnv = userContext.env as { TRACE_BUNDLE_R2_PILOT?: string };
		pilotEnv.TRACE_BUNDLE_R2_PILOT = "org-target";
		const { bundles } = await owner.listTraceBundles(listInput);
		expect(get).toHaveBeenCalledExactlyOnceWith(key);
		expect(bundles).toHaveLength(1);
		expect(bundles[0]).toMatchObject(fixture);
		delete pilotEnv.TRACE_BUNDLE_R2_PILOT;

		await owner.recordTraceBundle(fixture);
		expect(selectPointer.get(scope.bundleId)).toEqual({
			archive_body_sha256: sha256,
		});
		await expect(operator.archiveTraceBundleBody(scope)).resolves.toEqual(
			receipt,
		);
		expect(put).toHaveBeenCalledTimes(2);

		await owner.recordTraceBundle({ ...fixture, metadata: { late: true } });
		expect(selectPointer.get(scope.bundleId)).toEqual({
			archive_body_sha256: null,
		});
		get.mockClear();
		await expect(owner.listTraceBundles(listInput)).resolves.toMatchObject({
			bundles: [
				{ id: scope.bundleId, metadata: { ...fixture.metadata, late: true } },
			],
		});
		expect(get).not.toHaveBeenCalled();

		put.mockImplementationOnce(async (archiveKey, body) => {
			objects.set(archiveKey, body.slice());
			await owner.recordTraceBundle({ ...fixture, metadata: { raced: true } });
		});
		await expect(operator.archiveTraceBundleBody(scope)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(selectPointer.get(scope.bundleId)).toEqual({
			archive_body_sha256: null,
		});
	});

	test("moves a pilot organization's trace bundle bodies to R2 with parity and restore", async () => {
		const { userContext, sqlite } = routeFixture();
		const previousDb = env.DB;
		Object.assign(env, { DB: createD1Facade(sqlite) });
		onTestFinished(() => {
			Object.assign(env, { DB: previousDb });
			sqlite.close();
		});
		const objects = new Map<string, Uint8Array<ArrayBuffer>>();
		const get = vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body
				? {
						size: body.byteLength,
						arrayBuffer: async () => body.slice().buffer,
					}
				: null;
		});
		const put = vi.fn(async (key: string, body: Uint8Array<ArrayBuffer>) => {
			objects.set(key, body.slice());
		});
		userContext.env.TEDI_R2_BUCKET = { put, get } as unknown as R2Bucket;
		const pilotEnv = userContext.env as { TRACE_BUNDLE_R2_PILOT?: string };
		const owner = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		const operator = createRouterClient(harnessContractRouter, {
			context: {
				...userContext,
				authType: "apikey",
				user: undefined,
				apiKey: {
					id: "move-operator",
					name: "Move operator",
					organizationId: "org-target",
					scopes: ["platform:admin"],
				},
			},
		});
		const bundle = (id: string) => ({
			id,
			tediId: "tedi-target",
			orgId: "org-target",
			runId: `run-${id}`,
			harnessVersionId: "hv-target",
			createdAt: `2026-09-22T00:00:0${id.slice(1)}.000Z`,
			outcome: "success" as const,
			summary: `Summary ${id}`,
			metadata: { id, nested: { b: 2, a: 1 } },
		});
		for (const id of ["b1", "b2", "b3"]) {
			await owner.recordTraceBundle(bundle(id));
		}
		sqlite.exec(`INSERT INTO trace_bundles (id, tedi_id, org_id, run_id, harness_version_id, outcome, summary, created_at)
			VALUES ('other-1', 'tedi-other', 'org-other', 'run-other', 'hv-other', 'success', 'Other', '2026-09-22T00:00:00.000Z')`);
		const pointers = () =>
			sqlite
				.prepare(
					"SELECT id, archive_body_sha256 IS NOT NULL AS indexed FROM trace_bundles ORDER BY id",
				)
				.all();
		const org = { organizationId: "org-target" };
		const parity = async () => {
			const first = await operator.moveTraceBundleBodies({
				...org,
				action: "parity",
				limit: 2,
			});
			expect(first.nextAfterId).toBe("b2");
			const second = await operator.moveTraceBundleBodies({
				...org,
				action: "parity",
				limit: 2,
				afterId: "b2",
				sharedDigest: first.sharedDigest,
				r2Digest: first.r2Digest,
			});
			expect(second.nextAfterId).toBeNull();
			return {
				rows: first.rows + second.rows,
				matched: first.matched + second.matched,
				unindexed: first.unindexed + second.unindexed,
				mismatched: [...first.mismatched, ...second.mismatched],
				missing: [...first.missing, ...second.missing],
				sharedDigest: second.sharedDigest,
				r2Digest: second.r2Digest,
			};
		};

		await expect(
			operator.moveTraceBundleBodies({ ...org, action: "archive" }),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		const before = await parity();
		expect(before).toMatchObject({ rows: 3, matched: 0, unindexed: 3 });
		expect(before.r2Digest).not.toBe(before.sharedDigest);

		pilotEnv.TRACE_BUNDLE_R2_PILOT = "org-target";
		await expect(
			operator.moveTraceBundleBodies({ ...org, action: "archive", limit: 2 }),
		).resolves.toMatchObject({ plane: "r2", rows: 2, changed: 2 });
		await expect(
			operator.moveTraceBundleBodies({
				...org,
				action: "archive",
				afterId: "b2",
			}),
		).resolves.toMatchObject({ rows: 1, changed: 1, nextAfterId: null });
		const after = await parity();
		expect(after).toMatchObject({
			rows: 3,
			matched: 3,
			unindexed: 0,
			mismatched: [],
			missing: [],
		});
		expect(after.sharedDigest).toBe(before.sharedDigest);
		expect(after.r2Digest).toBe(after.sharedDigest);
		expect(
			[...objects.keys()].every((key) => key.includes("/org-target/")),
		).toBe(true);

		const [firstKey] = objects.keys();
		const original = objects.get(firstKey!)!;
		const corrupt = original.slice();
		corrupt[0] ^= 1;
		objects.set(firstKey!, corrupt);
		expect((await parity()).mismatched).toHaveLength(1);
		objects.set(firstKey!, original);

		await owner.recordTraceBundle(bundle("b4"));
		expect(pointers()).toEqual([
			{ id: "b1", indexed: 1 },
			{ id: "b2", indexed: 1 },
			{ id: "b3", indexed: 1 },
			{ id: "b4", indexed: 1 },
			{ id: "other-1", indexed: 0 },
		]);
		get.mockClear();
		await expect(
			owner.listTraceBundles({ tediId: "tedi-target", bundleId: "b4" }),
		).resolves.toMatchObject({ bundles: [bundle("b4")] });
		expect(get).toHaveBeenCalledOnce();

		get.mockClear();
		const readObject = get.getMockImplementation()!;
		const releaseFirstRead = Promise.withResolvers<void>();
		get.mockImplementationOnce(async (key) => {
			await releaseFirstRead.promise;
			return readObject(key);
		});
		const listing = owner.listTraceBundles({ tediId: "tedi-target" });
		const concurrentReads = vi
			.waitFor(() => expect(get).toHaveBeenCalledTimes(4))
			.finally(() => releaseFirstRead.resolve());
		const [archived] = await Promise.all([listing, concurrentReads]);
		expect(archived.bundles.map((row) => row.id)).toEqual([
			"b4",
			"b3",
			"b2",
			"b1",
		]);

		delete pilotEnv.TRACE_BUNDLE_R2_PILOT;
		await expect(
			operator.moveTraceBundleBodies({ ...org, action: "restore" }),
		).resolves.toMatchObject({ plane: "shared", changed: 4, conflicts: [] });
		expect(pointers().every((row) => row.indexed === 0)).toBe(true);
		get.mockClear();
		const { bundles } = await owner.listTraceBundles({ tediId: "tedi-target" });
		expect(bundles.map((row) => row.summary).sort()).toEqual([
			"Summary b1",
			"Summary b2",
			"Summary b3",
			"Summary b4",
		]);
		expect(get).not.toHaveBeenCalled();

		sqlite
			.prepare("UPDATE trace_bundles SET metadata = ? WHERE id = ?")
			.run("{", "b2");
		pilotEnv.TRACE_BUNDLE_R2_PILOT = "org-target";
		await expect(
			operator.moveTraceBundleBodies({ ...org, action: "archive" }),
		).resolves.toMatchObject({ rows: 4, changed: 3, conflicts: ["b2"] });
		await expect(
			operator.moveTraceBundleBodies({ ...org, action: "parity" }),
		).resolves.toMatchObject({ rows: 4, matched: 3, mismatched: ["b2"] });
	});

	test("moves a pilot organization's subject trace bundle bodies to R2 with parity and restore", async () => {
		const { userContext, sqlite } = routeFixture();
		const previousDb = env.DB;
		Object.assign(env, { DB: createD1Facade(sqlite) });
		onTestFinished(() => {
			Object.assign(env, { DB: previousDb });
			sqlite.close();
		});
		const objects = new Map<string, Uint8Array<ArrayBuffer>>();
		const get = vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body
				? {
						size: body.byteLength,
						arrayBuffer: async () => body.slice().buffer,
					}
				: null;
		});
		const put = vi.fn(async (key: string, body: Uint8Array<ArrayBuffer>) => {
			objects.set(key, body.slice());
		});
		const bucket = {
			put,
			get,
			list: async ({ prefix }: { prefix: string }) => ({
				objects: [...objects.keys()]
					.filter((key) => key.startsWith(prefix))
					.map((key) => ({ key })),
				truncated: false,
			}),
			delete: async (keys: string[]) => {
				for (const key of keys) objects.delete(key);
			},
		} as unknown as R2Bucket;
		userContext.env.TEDI_R2_BUCKET = bucket;
		const pilotEnv = userContext.env as { TRACE_BUNDLE_R2_PILOT?: string };
		sqlite.exec(`INSERT INTO harness_subject_trace_bundles (
				id, subject_kind, subject_id, org_id, conversation_id, run_id, harness_version_id, created_at, outcome, summary, metadata
			) VALUES
				('s1', 'kernel', 'kernel:org-target', 'org-target', 'conv-1', 's1', 'v', '2026-09-24', 'success', 'Summary s1', '{"b":2,"a":1}'),
				('s2', 'kernel', 'kernel:org-target', 'org-target', 'conv-2', 's2', 'v', '2026-09-23', 'failure', 'Summary s2', NULL),
				('s3', 'kernel', 'kernel:org-target', 'org-target', NULL, 's3', 'v', '2026-09-22', NULL, 'Running', NULL),
				('o1', 'kernel', 'kernel:org-other', 'org-other', NULL, 'o1', 'v', '2026-09-22', 'success', 'Other', NULL)`);
		const owner = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		const operator = createRouterClient(harnessContractRouter, {
			context: {
				...userContext,
				authType: "apikey",
				user: undefined,
				apiKey: {
					id: "move-operator",
					name: "Move operator",
					organizationId: "org-target",
					scopes: ["platform:admin"],
				},
			},
		});
		const move = (
			action: "archive" | "parity" | "restore",
			extra: { afterId?: string } = {},
		) =>
			operator.moveTraceBundleBodies({
				organizationId: "org-target",
				table: "harness_subject_trace_bundles",
				action,
				...extra,
			});

		await expect(move("archive")).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
		});
		const before = await move("parity");
		expect(before).toMatchObject({ rows: 3, matched: 0, unindexed: 3 });

		pilotEnv.TRACE_BUNDLE_R2_PILOT = "org-target";
		await expect(move("archive")).resolves.toMatchObject({
			table: "harness_subject_trace_bundles",
			plane: "r2",
			rows: 2,
			changed: 2,
		});
		const after = await move("parity");
		expect(after).toMatchObject({ rows: 3, matched: 2, unindexed: 1 });
		expect(after.sharedDigest).toBe(before.sharedDigest);
		sqlite.exec(
			"UPDATE harness_subject_trace_bundles SET summary = NULL, metadata = NULL WHERE id = 's1'",
		);
		get.mockClear();
		const { bundles } = await owner.listKernelTraceBundles({});
		expect(bundles.find((row) => row.id === "s1")).toMatchObject({
			summary: "Summary s1",
			metadata: { a: 1, b: 2 },
		});
		expect(get).toHaveBeenCalledTimes(2);
		sqlite.exec(
			`UPDATE harness_subject_trace_bundles SET summary = 'Summary s1', metadata = '{"b":2,"a":1}' WHERE id = 's1'`,
		);

		delete pilotEnv.TRACE_BUNDLE_R2_PILOT;
		await expect(move("restore")).resolves.toMatchObject({
			plane: "shared",
			changed: 2,
			conflicts: [],
		});
		await expect(move("parity")).resolves.toMatchObject({
			matched: 0,
			unindexed: 3,
			sharedDigest: before.sharedDigest,
		});
		get.mockClear();
		await owner.listKernelTraceBundles({});
		expect(get).not.toHaveBeenCalled();

		await deleteConversationHarnessSubjectTraceBundleArchives(
			bucket,
			"org-target",
			["conv-1"],
		);
		expect([...objects.keys()]).toHaveLength(1);
		expect([...objects.keys()][0]).toContain("/org-target/conv-2/");
	});

	test("copies a pilot organization's app code blobs to R2 and reads the verified copy", async () => {
		const { userContext, sqlite, db } = routeFixture();
		const previousDb = env.DB;
		Object.assign(env, { DB: createD1Facade(sqlite) });
		onTestFinished(() => {
			Object.assign(env, { DB: previousDb });
			sqlite.close();
		});
		const objects = new Map<string, string>();
		const get = vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body === undefined ? null : { text: async () => body };
		});
		const put = vi.fn(async (key: string, body: string) => {
			objects.set(key, body);
		});
		const bucket = { get, put } as unknown as R2Bucket;
		userContext.env.R2_BUCKET = bucket;
		const pilotEnv = userContext.env as { GADGET_CODE_R2_PILOT?: string };
		const files = JSON.stringify({ "client.js": "export default 1" });
		const sha = await osGadgetCodeSha256(files);
		sqlite.exec(`PRAGMA foreign_keys = OFF;
			INSERT INTO os_gadget_code_blobs (organization_id, sha256, files, code_length, created_at) VALUES
				('org-target', '${sha}', '${files}', 16, 'now'),
				('org-other', '${sha}', '${files}', 16, 'now');
			INSERT INTO os_gadget_code (revision_id, organization_id, gadget_id, files, code_length, files_sha256, created_at) VALUES
				('rev-1', 'org-target', 'gd-1', '', 16, '${sha}', 'now')`);
		const operator = createRouterClient(harnessContractRouter, {
			context: {
				...userContext,
				authType: "apikey",
				user: undefined,
				apiKey: {
					id: "move-operator",
					name: "Move operator",
					organizationId: "org-target",
					scopes: ["platform:admin"],
				},
			},
		});
		const move = (action: "archive" | "parity" | "restore") =>
			operator.moveTraceBundleBodies({
				organizationId: "org-target",
				table: "os_gadget_code_blobs",
				action,
			});
		const scope = { organizationId: "org-target", revisionId: "rev-1" };

		await expect(move("archive")).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
		});
		await expect(move("restore")).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
		});
		const before = await move("parity");
		expect(before).toMatchObject({ rows: 1, matched: 0, unindexed: 1 });

		pilotEnv.GADGET_CODE_R2_PILOT = "org-target";
		await expect(move("archive")).resolves.toMatchObject({
			plane: "r2",
			rows: 1,
			changed: 1,
		});
		const after = await move("parity");
		expect(after).toMatchObject({ matched: 1, unindexed: 0, mismatched: [] });
		expect(after.r2Digest).toBe(after.sharedDigest);
		expect([...objects.keys()]).toEqual([
			`os-gadget-code-blobs/v1/org-target/${sha}.json`,
		]);

		// The pilot read serves the R2 copy, not the core files.
		sqlite.exec(
			"UPDATE os_gadget_code_blobs SET files = 'core' WHERE organization_id = 'org-target'",
		);
		await expect(
			readOsGadgetCode(db, bucket, userContext.env, scope),
		).resolves.toMatchObject({ gadgetId: "gd-1", files, filesSha256: sha });
		// A copy that does not match its hash is never served.
		objects.set([...objects.keys()][0]!, "tampered");
		await expect(
			readOsGadgetCode(db, bucket, userContext.env, scope),
		).resolves.toMatchObject({ files: "core" });

		delete pilotEnv.GADGET_CODE_R2_PILOT;
		get.mockClear();
		await expect(
			readOsGadgetCode(db, bucket, userContext.env, scope),
		).resolves.toMatchObject({ files: "core" });
		expect(get).not.toHaveBeenCalled();
	});

	test("archives harness eval result bodies in R2 while preserving provenance, subject trace refs, and replay", async () => {
		const { userContext, sqlite } = routeFixture();
		const previousDb = env.DB;
		Object.assign(env, { DB: createD1Facade(sqlite) });
		onTestFinished(() => {
			Object.assign(env, { DB: previousDb });
			sqlite.close();
		});

		const objects = new Map<string, Uint8Array<ArrayBuffer>>();
		const get = vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body
				? {
						size: body.byteLength,
						arrayBuffer: async () => body.slice().buffer,
					}
				: null;
		});
		const put = vi.fn(async (key: string, body: Uint8Array<ArrayBuffer>) => {
			objects.set(key, body.slice());
		});
		userContext.env.TEDI_R2_BUCKET = { put, get } as unknown as R2Bucket;
		const owner = createRouterClient(harnessContractRouter, {
			context: userContext,
		});
		const foreign = createRouterClient(harnessContractRouter, {
			context: { ...userContext, organizationId: "org-other" },
		});
		const operator = createRouterClient(harnessContractRouter, {
			context: {
				...userContext,
				authType: "apikey",
				user: undefined,
				apiKey: {
					id: "archive-operator",
					name: "Archive operator",
					organizationId: "org-target",
					scopes: ["platform:admin"],
				},
			},
		});
		const listInput = {
			resultId: "eval-archive-fixture",
			tediId: "tedi-target",
		};
		const scope = { ...listInput, organizationId: "org-target" };
		const fixture = {
			id: scope.resultId,
			tediId: scope.tediId,
			orgId: "org-target",
			harnessVersionId: "hv-target",
			score: 0.94,
			gates: { grounding: true, safety: true, tool_hygiene: false },
			passed: true,
			lane: "validation",
			taskSetId: "ts-core-v2",
			createdAt: "2026-09-22T00:00:00.000Z",
			metadata: {
				runId: "fixture-run",
				traceBundleId: "terminal-fixture",
				subjectKind: "tedi",
				subjectId: "tedi-target",
				note: "Résumé\n東京",
				excerpt: ["☺", null],
			},
		};
		const selectPointer = sqlite.prepare(
			"SELECT archive_body_sha256 FROM harness_eval_results WHERE id = ?",
		);
		await owner.recordEvalResult(fixture);

		await expect(owner.archiveEvalResultBody(scope)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			operator.archiveEvalResultBody({
				...scope,
				organizationId: "org-other",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(get).not.toHaveBeenCalled();

		put.mockImplementationOnce(async (key, body) => {
			const corrupt = body.slice();
			corrupt[0] ^= 1;
			objects.set(key, corrupt);
		});
		await expect(operator.archiveEvalResultBody(scope)).rejects.toThrow(
			"digest mismatch",
		);
		expect(selectPointer.get(scope.resultId)).toEqual({
			archive_body_sha256: null,
		});
		objects.clear();

		const expectedBytes = new TextEncoder().encode(
			JSON.stringify({
				gates: fixture.gates,
				harnessVersionId: fixture.harnessVersionId,
				metadata: {
					excerpt: fixture.metadata.excerpt,
					note: fixture.metadata.note,
					runId: fixture.metadata.runId,
					subjectId: fixture.metadata.subjectId,
					subjectKind: fixture.metadata.subjectKind,
					traceBundleId: fixture.metadata.traceBundleId,
				},
				resultId: scope.resultId,
				tediId: scope.tediId,
			}),
		);
		const sha256 = await sha256Hex(expectedBytes);
		const key = `harness-eval-results/v1/org-target/tedi-target/${sha256}.json`;
		const receipt = await operator.archiveEvalResultBody(scope);
		expect(receipt).toEqual({
			resultId: scope.resultId,
			sha256,
			bytes: expectedBytes.byteLength,
		});
		expect(objects.get(key)).toEqual(expectedBytes);
		expect(selectPointer.get(scope.resultId)).toEqual({
			archive_body_sha256: sha256,
		});

		get.mockClear();
		await expect(foreign.listEvalResults(listInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			foreign.listEvalResults({ ...listInput, tediId: "tedi-other" }),
		).resolves.toEqual({ results: [] });
		expect(get).not.toHaveBeenCalled();

		const { results } = await owner.listEvalResults(listInput);
		expect(get).toHaveBeenCalledExactlyOnceWith(key);
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			...fixture,
			orgId: "org-target",
		});
		expect("archiveBodySha256" in results[0]!).toBe(false);
		expect("archiveBodyBytes" in results[0]!).toBe(false);

		get.mockClear();
		const summary = await owner.getEvalSummaryForVersion({
			tediId: scope.tediId,
			harnessVersionId: fixture.harnessVersionId,
		});
		expect(summary.summary).toMatchObject({
			harnessVersionId: fixture.harnessVersionId,
			total: 1,
			passedCount: 1,
			failedCount: 0,
			latestScore: 0.94,
			latestPassByLane: { validation: true },
		});
		expect(get).not.toHaveBeenCalled();

		// Idempotent replay preserves the archive pointer and re-archive does not re-put.
		await owner.recordEvalResult(fixture);
		expect(selectPointer.get(scope.resultId)).toEqual({
			archive_body_sha256: sha256,
		});
		await expect(operator.archiveEvalResultBody(scope)).resolves.toEqual(
			receipt,
		);
		expect(put).toHaveBeenCalledTimes(2);

		// Missing archived R2 object fails closed instead of reading inline DB columns.
		objects.delete(key);
		await expect(owner.listEvalResults(listInput)).rejects.toThrow(
			"archive object is missing",
		);
	});
});
