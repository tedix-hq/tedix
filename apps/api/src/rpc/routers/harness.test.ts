import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { createDbClient } from "@tedix/db/client";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
} from "@tedix/db/schema/deletion-inventory";
import { traceBundles } from "@tedix/db/schema/harness-trace-bundles";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { env } from "cloudflare:workers";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { harnessContractRouter } from "./harness";
import { harnessVersionBelongsToTedi } from "./harness-access";
import { stampHarnessEvalRecorder } from "./harness-eval";
import { KERNEL_TRACE_BUNDLE_FILE_NAMES } from "./kernel/kernel-trace-bundle-writer";
import { readOsGadgetCode } from "../../services/gadget-code-archive";
import { deleteConversationHarnessSubjectTraceBundleArchives } from "../../services/harness-subject-trace-bundle-archive";
import { moveTraceBundleBodies } from "../../services/trace-bundle-archive";
import { osGadgetCodeSha256 } from "@tedix/db/queries/os-workspaces/gadget-code";
import { createApiPostgresFixture } from "./__tests__/api-postgres";

const context = (overrides: Partial<BaseContext>): BaseContext =>
	overrides as BaseContext;

async function routeFixture() {
	const { db, engine } = await createApiPostgresFixture();
	await engine.exec(`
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
	const clientFor = (overrides: Partial<BaseContext> = {}) =>
		createRouterClient(harnessContractRouter, {
			context: { ...userContext, ...overrides },
		});
	return { engine, db, userContext, clientFor };
}

async function archiveFixture() {
	const fixture = await routeFixture();
	const { clientFor } = fixture;
	// Object writes use the independent storage fence ledger.
	const ledger = new DatabaseSync(":memory:");
	onTestFinished(() => ledger.close());
	ledger.exec(
		schemaDdl(organizationStorageDeletions, organizationStorageWrites),
	);
	const previousDb = env.DB;
	Object.assign(env, { DB: createD1Facade(ledger) });
	onTestFinished(() => {
		Object.assign(env, { DB: previousDb });
	});

	const operator = clientFor({
		authType: "apikey",
		user: undefined,
		apiKey: {
			id: "archive-operator",
			name: "Archive operator",
			organizationId: "org-target",
			scopes: ["platform:admin"],
		},
	});
	return { ...fixture, owner: clientFor(), operator };
}

async function traceArchiveFixture() {
	const fixture = await archiveFixture();
	const objects = new Map<string, Uint8Array<ArrayBuffer>>();
	const get = vi.fn(async (key: string) => {
		const body = objects.get(key);
		return body
			? { size: body.byteLength, arrayBuffer: async () => body.slice().buffer }
			: null;
	});
	const put = vi.fn(async (key: string, body: Uint8Array<ArrayBuffer>) => {
		objects.set(key, body.slice());
	});
	const bucket = {
		get,
		put,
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
	fixture.userContext.env.TEDI_R2_BUCKET = bucket;
	const pilotEnv = fixture.userContext.env as {
		TRACE_BUNDLE_R2_PILOT?: string;
	};
	return { ...fixture, objects, get, put, bucket, pilotEnv };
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

describe("harness platform trace endpoints", () => {
	test.each(["readKernelTraceBundleFile", "deleteKernelTraceBundle"])(
		"rejects a tenant caller over RPC in %s",
		async (route) => {
			const { userContext } = await routeFixture();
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
				{ prefix: "/rpc", context: userContext },
			);

			expect(result.response?.status).toBe(403);
		},
	);
});

test("lists recent kernel trace metadata and archive sizes for the caller's organization admin", async () => {
	const { engine, userContext, clientFor } = await routeFixture();
	const prefix = "kernel/org-target/harness/runs/recent/";
	await engine.exec(`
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
			size: name === "manifest.json" ? 7 : 3,
		})),
	}));
	Object.assign(userContext.env, {
		TEDI_R2_BUCKET_NAME: "traces",
		TEDI_R2_BUCKET: { list },
	});
	await expect(
		clientFor({ organizationId: undefined }).listKernelTraceBundles({}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		clientFor({ userRole: "member" }).listKernelTraceBundles({
			includeSize: true,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(list).not.toHaveBeenCalled();

	const { bundles } = await clientFor({
		userRole: "admin",
	}).listKernelTraceBundles({
		includeSize: true,
	});
	expect(bundles).toMatchObject([
		{
			runId: "recent",
			createdAt: "2026-09-24",
			outcome: "success",
			sizeBytes: 22,
		},
		{ runId: "older", outcome: "failure", sizeBytes: null },
	]);
	expect(bundles[0]).not.toHaveProperty("summary");
	expect(bundles[0]).not.toHaveProperty("bundleUri");
	expect(list).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ prefix }),
	);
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
			const { clientFor } = await routeFixture();
			const client = clientFor();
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

	test("accepts legacy null-org versions only for their canonical tedi", () => {
		const tedi = { id: "tedi-target", organizationId: "org-target" };
		expect(
			harnessVersionBelongsToTedi(tedi, { tediId: "tedi-target", orgId: null }),
		).toBe(true);
		expect(
			harnessVersionBelongsToTedi(tedi, { tediId: "tedi-peer", orgId: null }),
		).toBe(false);
	});

	test("rejects a version with an inconsistent organization stamp", async () => {
		const { clientFor, engine } = await routeFixture();
		await engine.exec(
			"UPDATE harness_versions SET org_id = 'org-other' WHERE id = 'hv-target'",
		);
		await expect(
			clientFor().getEvalSummaryForVersion({
				tediId: "tedi-target",
				harnessVersionId: "hv-target",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("rejects ensureActiveHarnessVersion stamped with another organization", async () => {
		const { clientFor, engine } = await routeFixture();
		const client = clientFor();
		await expect(
			client.ensureActiveHarnessVersion({
				tediId: "tedi-target",
				orgId: "org-other",
				components: { directives: "h1" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM harness_versions WHERE tedi_id = 'tedi-target'",
				)
			).rows,
		).toEqual([{ n: 1 }]);

		const { version } = await client.ensureActiveHarnessVersion({
			tediId: "tedi-target",
			components: { directives: "h1" },
		});
		expect(version.orgId).toBe("org-target");
	});

	test("forces the canonical organization on an accepted eval result", async () => {
		const { clientFor, engine } = await routeFixture();
		await clientFor().recordEvalResult(evalResultInput);
		expect(
			(await engine.query("SELECT org_id FROM harness_eval_results")).rows,
		).toEqual([{ org_id: "org-target" }]);
	});

	test("allows a platform principal to write a matching cross-org tuple", async () => {
		const { clientFor, engine } = await routeFixture();
		const client = clientFor({
			authType: "apikey",
			user: undefined,
			apiKey: {
				id: "platform-key",
				name: "platform",
				organizationId: "org-target",
				scopes: ["platform:admin", "tedis:write"],
			},
		});
		await client.recordEvalResult({
			...evalResultInput,
			id: "result-other",
			tediId: "tedi-other",
			harnessVersionId: "hv-other",
		});
		expect(
			(
				await engine.query(
					"SELECT org_id FROM harness_eval_results WHERE id = 'result-other'",
				)
			).rows,
		).toEqual([{ org_id: "org-other" }]);
	});

	test("does not stamp an unpersisted score from a conflicting eval-run retry", async () => {
		const { clientFor, engine } = await routeFixture();
		const client = clientFor();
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
		const runRows = await engine.query(
			"SELECT mean_score FROM harness_eval_runs WHERE id = 'run-retry'",
		);
		expect(runRows.rows).toEqual([{ mean_score: 1 }]);
		const versionRows = await engine.query(
			"SELECT metadata FROM harness_versions WHERE id = 'hv-target'",
		);
		expect(versionRows.rows[0]?.metadata).toMatchObject({
			latestEval: { meanScore: 1 },
		});
	});

	test("rejects a trace id collision without changing the existing peer bundle", async () => {
		const { clientFor, engine } = await routeFixture();
		const client = clientFor();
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
			(
				await engine.query(
					"SELECT tedi_id, artifact_ids FROM trace_bundles WHERE id = 'shared-bundle'",
				)
			).rows,
		).toEqual([{ tedi_id: "tedi-peer", artifact_ids: ["peer-artifact"] }]);
	});

	test("indexes verified terminal R2 bytes by original ID and preserves tenant and proof lookups", async () => {
		const { engine, clientFor, owner, operator, objects, get, put, pilotEnv } =
			await traceArchiveFixture();
		const foreign = clientFor({ organizationId: "org-other" });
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
		const selectPointer = async () =>
			(
				await engine.query(
					"SELECT archive_body_sha256 FROM trace_bundles WHERE id = $1",
					[scope.bundleId],
				)
			).rows[0];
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
		expect(await selectPointer()).toEqual({
			archive_body_sha256: null,
		});
		objects.clear();

		const receipt = await operator.archiveTraceBundleBody(scope);
		const key = `trace-bundle-bodies/v1/org-target/tedi-target/${receipt.sha256}.json`;
		const bytes = objects.get(key)!;
		expect(receipt).toEqual({
			bundleId: scope.bundleId,
			sha256: await sha256Hex(bytes),
			bytes: bytes.byteLength,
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
		pilotEnv.TRACE_BUNDLE_R2_PILOT = "org-target";
		await expect(owner.listTraceBundles(listInput)).resolves.toMatchObject({
			bundles: [fixture],
		});
		expect(get).toHaveBeenCalledExactlyOnceWith(key);
		delete pilotEnv.TRACE_BUNDLE_R2_PILOT;

		await owner.recordTraceBundle(fixture);
		expect(await selectPointer()).toEqual({
			archive_body_sha256: receipt.sha256,
		});
		await expect(operator.archiveTraceBundleBody(scope)).resolves.toEqual(
			receipt,
		);
		expect(put).toHaveBeenCalledTimes(2);

		await owner.recordTraceBundle({ ...fixture, metadata: { late: true } });
		expect(await selectPointer()).toEqual({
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
		expect(await selectPointer()).toEqual({
			archive_body_sha256: null,
		});
	});

	test("moves a pilot organization's trace bundle bodies to R2 with parity and restore", async () => {
		const { engine, objects, get, owner, operator, pilotEnv } =
			await traceArchiveFixture();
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
		await engine.exec(`INSERT INTO trace_bundles (id, tedi_id, org_id, run_id, harness_version_id, outcome, summary, created_at)
			VALUES ('other-1', 'tedi-other', 'org-other', 'run-other', 'hv-other', 'success', 'Other', '2026-09-22T00:00:00.000Z')`);
		const pointers = async () =>
			(
				await engine.query<{ id: string; indexed: boolean }>(
					"SELECT id, archive_body_sha256 IS NOT NULL AS indexed FROM trace_bundles ORDER BY id",
				)
			).rows;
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
				afterId: first.nextAfterId!,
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
		const [firstKey] = objects.keys();
		const original = objects.get(firstKey!)!;
		const corrupt = original.slice();
		corrupt[0] ^= 1;
		objects.set(firstKey!, corrupt);
		expect((await parity()).mismatched).toHaveLength(1);
		objects.set(firstKey!, original);

		await owner.recordTraceBundle(bundle("b4"));
		expect(await pointers()).toEqual([
			{ id: "b1", indexed: true },
			{ id: "b2", indexed: true },
			{ id: "b3", indexed: true },
			{ id: "b4", indexed: true },
			{ id: "other-1", indexed: false },
		]);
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
		expect((await pointers()).every((row) => !row.indexed)).toBe(true);
		get.mockClear();
		const { bundles } = await owner.listTraceBundles({ tediId: "tedi-target" });
		expect(bundles.map((row) => row.summary).sort()).toEqual([
			"Summary b1",
			"Summary b2",
			"Summary b3",
			"Summary b4",
		]);
		expect(get).not.toHaveBeenCalled();

		// Postgres JSONB rejects a malformed body before it can reach the archiver.
		await expect(
			engine.query("UPDATE trace_bundles SET metadata = $1 WHERE id = 'b2'", [
				"{",
			]),
		).rejects.toMatchObject({ code: "22P02" });
		pilotEnv.TRACE_BUNDLE_R2_PILOT = "org-target";
		await expect(
			operator.moveTraceBundleBodies({ ...org, action: "archive" }),
		).resolves.toMatchObject({ rows: 4, changed: 4, conflicts: [] });
		await expect(
			operator.moveTraceBundleBodies({ ...org, action: "parity" }),
		).resolves.toMatchObject({ rows: 4, matched: 4, mismatched: [] });
	});

	test("reports legacy D1 bundles with malformed JSON instead of archiving them", async () => {
		const sqlite = new DatabaseSync(":memory:", {
			enableForeignKeyConstraints: false,
		});
		onTestFinished(() => sqlite.close());
		sqlite.exec(schemaDdl(traceBundles));
		sqlite.exec(`
			INSERT INTO trace_bundles (id, tedi_id, org_id, run_id, harness_version_id, outcome, metadata, created_at)
			VALUES ('malformed', 'tedi-target', 'org-target', 'run-1', 'hv-target', 'success', '{', '2026-09-22')
		`);
		const db = createDbClient(createD1Facade(sqlite));
		const bucket = { put: vi.fn() } as unknown as R2Bucket;
		const env = { TRACE_BUNDLE_R2_PILOT: "org-target" };
		const input = {
			organizationId: "org-target",
			table: "trace_bundles",
		} as const;
		await expect(
			moveTraceBundleBodies(db, bucket, env, { ...input, action: "archive" }),
		).resolves.toMatchObject({
			rows: 1,
			changed: 0,
			conflicts: ["malformed"],
		});
		await expect(
			moveTraceBundleBodies(db, bucket, env, { ...input, action: "parity" }),
		).resolves.toMatchObject({
			rows: 1,
			matched: 0,
			mismatched: ["malformed"],
		});
		expect(bucket.put).not.toHaveBeenCalled();
	});

	test("moves a pilot organization's subject trace bundle bodies to R2 with parity and restore", async () => {
		const { engine, objects, get, bucket, owner, operator, pilotEnv } =
			await traceArchiveFixture();
		await engine.exec(`INSERT INTO harness_subject_trace_bundles (
				id, subject_kind, subject_id, org_id, conversation_id, run_id, harness_version_id, created_at, outcome, summary, metadata
			) VALUES
				('s1', 'kernel', 'kernel:org-target', 'org-target', 'conv-1', 's1', 'v', '2026-09-24', 'success', 'Summary s1', '{"b":2,"a":1}'),
				('s2', 'kernel', 'kernel:org-target', 'org-target', 'conv-2', 's2', 'v', '2026-09-23', 'failure', 'Summary s2', NULL),
				('s3', 'kernel', 'kernel:org-target', 'org-target', NULL, 's3', 'v', '2026-09-22', NULL, 'Running', NULL),
				('o1', 'kernel', 'kernel:org-other', 'org-other', NULL, 'o1', 'v', '2026-09-22', 'success', 'Other', NULL)`);
		const move = (action: "archive" | "parity" | "restore") =>
			operator.moveTraceBundleBodies({
				organizationId: "org-target",
				table: "harness_subject_trace_bundles",
				action,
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
		await engine.exec(
			"UPDATE harness_subject_trace_bundles SET summary = NULL, metadata = NULL WHERE id = 's1'",
		);
		get.mockClear();
		const { bundles } = await owner.listKernelTraceBundles({});
		expect(bundles.find((row) => row.id === "s1")).toMatchObject({
			summary: "Summary s1",
			metadata: { a: 1, b: 2 },
		});
		expect(get).toHaveBeenCalledTimes(2);
		await engine.exec(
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
		expect([...objects.keys()]).toEqual([
			expect.stringContaining("/org-target/conv-2/"),
		]);
	});

	test("copies a pilot organization's app code blobs to R2 and reads the verified copy", async () => {
		const { userContext, engine, db, operator } = await archiveFixture();
		const objects = new Map<string, string>();
		const get = vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body === undefined ? null : { text: async () => body };
		});
		const put = vi.fn(
			async (key: string, body: string, options: R2PutOptions) => {
				if (
					objects.has(key) &&
					(options.onlyIf as R2Conditional | undefined)?.etagDoesNotMatch ===
						"*"
				)
					return null;
				objects.set(key, body);
				return { key };
			},
		);
		const bucket = { get, put } as unknown as R2Bucket;
		userContext.env.R2_BUCKET = bucket;
		const pilotEnv = userContext.env as { GADGET_CODE_R2_PILOT?: string };
		const files = JSON.stringify({ "client.js": "export default 1" });
		const sha = await osGadgetCodeSha256(files);
		await engine.exec(`
			INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
			VALUES ('workspace-1', 'org-target', 'Archive workspace', 'user', 'user-1');
			INSERT INTO os_gadgets (id, organization_id, workspace_id, name, created_by_kind, created_by_id)
			VALUES ('gd-1', 'org-target', 'workspace-1', 'Archive gadget', 'user', 'user-1');
			INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id)
			VALUES ('rev-1', 'org-target', 'gd-1', 1, '{}', 'user', 'user-1');
			INSERT INTO os_gadget_code_blobs (organization_id, sha256, files, code_length, created_at) VALUES
				('org-target', '${sha}', '${files}', 16, 'now'),
				('org-other', '${sha}', '${files}', 16, 'now');
			INSERT INTO os_gadget_code (revision_id, organization_id, gadget_id, files, code_length, files_sha256, created_at) VALUES
				('rev-1', 'org-target', 'gd-1', '', 16, '${sha}', 'now')`);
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
		// Another writer can create the verified copy between the read and the put.
		const key = `os-gadget-code-blobs/v1/org-target/${sha}.json`;
		put.mockImplementationOnce(async () => {
			objects.set(key, files);
			return null;
		});
		await expect(move("archive")).resolves.toMatchObject({
			matched: 1,
			changed: 0,
		});
		objects.delete(key);
		await expect(move("archive")).resolves.toMatchObject({
			plane: "r2",
			rows: 1,
			changed: 1,
		});
		const after = await move("parity");
		expect(after).toMatchObject({ matched: 1, unindexed: 0, mismatched: [] });
		expect(after.r2Digest).toBe(after.sharedDigest);
		expect([...objects.keys()]).toEqual([key]);

		// The pilot read serves the R2 copy, not the core files.
		await engine.exec(
			"UPDATE os_gadget_code_blobs SET files = 'core' WHERE organization_id = 'org-target'",
		);
		await expect(
			readOsGadgetCode(db, bucket, userContext.env, scope),
		).resolves.toMatchObject({ gadgetId: "gd-1", files, filesSha256: sha });
		// A copy that does not match its hash is never served.
		await engine.query(
			"UPDATE os_gadget_code_blobs SET files = $1 WHERE organization_id = 'org-target'",
			[files],
		);
		objects.set(key, "tampered");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => warn.mockRestore());
		await expect(
			readOsGadgetCode(db, bucket, userContext.env, scope),
		).resolves.toMatchObject({ files });
		expect(warn.mock.calls).toEqual([
			[
				JSON.stringify({
					event: "gadget_code_archive_mismatched",
					revisionId: scope.revisionId,
					sha256: sha,
				}),
			],
		]);
		expect(put).toHaveBeenLastCalledWith(
			key,
			files,
			expect.objectContaining({ onlyIf: { etagDoesNotMatch: "*" } }),
		);
		await expect(put.mock.results.at(-1)?.value).resolves.toBeNull();
		expect(objects.get(key)).toBe("tampered");

		objects.delete(key);
		put.mockRejectedValueOnce(new Error("private storage diagnostic"));
		warn.mockClear();
		await expect(
			readOsGadgetCode(db, bucket, userContext.env, scope),
		).resolves.toMatchObject({ files });
		expect(warn.mock.calls).toEqual([
			[
				JSON.stringify({
					event: "gadget_code_archive_after_read_failed",
					revisionId: scope.revisionId,
					exception: { type: "Error" },
				}),
			],
		]);

		delete pilotEnv.GADGET_CODE_R2_PILOT;
		get.mockClear();
		await expect(
			readOsGadgetCode(db, bucket, userContext.env, scope),
		).resolves.toMatchObject({ files });
		expect(get).not.toHaveBeenCalled();
	});

	test("archives harness eval result bodies in R2 while preserving provenance, subject trace refs, and replay", async () => {
		const { engine, clientFor, owner, operator, objects, get, put } =
			await traceArchiveFixture();
		const foreign = clientFor({ organizationId: "org-other" });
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
		const selectPointer = async () =>
			(
				await engine.query(
					"SELECT archive_body_sha256 FROM harness_eval_results WHERE id = $1",
					[scope.resultId],
				)
			).rows[0];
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
		expect(await selectPointer()).toEqual({
			archive_body_sha256: null,
		});
		objects.clear();

		const receipt = await operator.archiveEvalResultBody(scope);
		const key = `harness-eval-results/v1/org-target/tedi-target/${receipt.sha256}.json`;
		const bytes = objects.get(key)!;
		expect(receipt).toEqual({
			resultId: scope.resultId,
			sha256: await sha256Hex(bytes),
			bytes: bytes.byteLength,
		});

		get.mockClear();
		await expect(foreign.listEvalResults(listInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			foreign.listEvalResults({ ...listInput, tediId: "tedi-other" }),
		).resolves.toEqual({ results: [] });
		expect(get).not.toHaveBeenCalled();

		const result = await owner.listEvalResults(listInput);
		expect(get).toHaveBeenCalledExactlyOnceWith(key);
		expect(result).toMatchObject({ results: [fixture] });
		expect(result.results[0]).not.toHaveProperty("archiveBodySha256");
		expect(result.results[0]).not.toHaveProperty("archiveBodyBytes");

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
		expect(await selectPointer()).toEqual({
			archive_body_sha256: receipt.sha256,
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
