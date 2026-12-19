import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	CMS_DEPLOY_JOB_ID_RE,
	cmsDeployWorkflowInstanceId,
	startCmsDeployWorkflow,
} from "./deploy-admission";

const SITE_ONE = "11111111-1111-4111-8111-111111111111";
const SITE_TWO = "22222222-2222-4222-8222-222222222222";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of open.splice(0)) await close();
});

type WorkflowState = "errored" | "running" | "complete";

async function fixture(state: WorkflowState = "errored") {
	const { db, engine, close } = await createMigratedPostgres();
	open.push(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-one', 'One', 'acme');
	`);
	const insertSite = (siteId: string) =>
		engine.query(
			`INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url)
			 VALUES ($1, 'org-one', 'acme', 'Site', 'https://example.test')`,
			[siteId],
		);
	await insertSite(SITE_ONE);

	const instances = new Map<string, { id: string; params: unknown }>();
	const flow = {
		instances,
		create: vi.fn(async (options: { id: string; params: unknown }) => {
			if (instances.has(options.id)) throw new Error("duplicate workflow id");
			instances.set(options.id, options);
			return { id: options.id };
		}),
		restart: vi.fn(async () => undefined),
		async get(id: string) {
			if (!instances.has(id)) throw new Error("missing workflow");
			return {
				id,
				status: async () => ({ status: state }),
				restart: flow.restart,
			};
		},
	};

	return {
		engine,
		flow,
		insertSite,
		activeBundle(version: number, sourceRevision: string | null) {
			return engine.query(
				`INSERT INTO tenant_bundles (id, slug, version, is_active, source_revision, deployed_at, r2_prefix, main_module, etag, modules_json)
				 VALUES ($1, 'acme', $2, true, $3, '2026-12-01T00:00:00.000Z', 'acme/', 'entry.js', 'fixture-etag', '[]')`,
				[`bundle-${version}`, version, sourceRevision],
			);
		},
		start(
			extra: {
				sourceCommit?: string;
				stageOnly?: boolean;
				summary?: string;
			} = {},
		) {
			return startCmsDeployWorkflow({
				workflow: flow,
				db,
				orgSlug: "acme",
				...extra,
			});
		},
	};
}

describe("cmsDeployWorkflowInstanceId", () => {
	it("keeps IDs bounded and inside the gateway's exempt job ID pattern", () => {
		const id = cmsDeployWorkflowInstanceId(
			SITE_ONE,
			"a".repeat(63),
			Number.MAX_SAFE_INTEGER,
			0,
			COMMIT_A,
		);
		expect(id).toBe(
			`cms-${SITE_ONE}-e0-v${Number.MAX_SAFE_INTEGER}-s${COMMIT_A}`,
		);
		expect(id.length).toBe(103);
		// apps/mcp secret-egress-scan exempts job IDs only under this identical pattern.
		expect(CMS_DEPLOY_JOB_ID_RE.source).toBe(
			"^cms-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-e[0-9]{1,16}-v[1-9][0-9]{0,15}(?:-s[a-f0-9]{40})?$",
		);
		expect(id).toMatch(CMS_DEPLOY_JOB_ID_RE);
		expect(cmsDeployWorkflowInstanceId(SITE_ONE, "acme", 1, 0)).toMatch(
			CMS_DEPLOY_JOB_ID_RE,
		);
	});

	it.each([
		["bad", "acme", 1, undefined, "site ID"],
		[SITE_ONE, "Acme", 1, undefined, "slug"],
		[SITE_ONE, "acme", 0, undefined, "version"],
		[SITE_ONE, "acme", 1, "bad", "source commit"],
	] as const)(
		"rejects invalid input (%s, %s, v%s, %s)",
		(site, slug, version, source, error) => {
			expect(() =>
				cmsDeployWorkflowInstanceId(site, slug, version, 0, source),
			).toThrow(error);
		},
	);
});

describe("CMS deploy workflow admission", () => {
	it("pins the current active site in the workflow ID and required payload", async () => {
		const { engine, flow, start } = await fixture();
		const result = await start();
		expect(result).toEqual({ jobId: `cms-${SITE_ONE}-e0-v1`, reused: false });
		expect(flow.instances.get(result.jobId)?.params).toEqual({
			siteId: SITE_ONE,
			restoreEpoch: 0,
			orgSlug: "acme",
			summary: undefined,
			sourceCommit: undefined,
			nextBundleVersion: 1,
			expectedActiveVersion: null,
		});
		expect(
			(await engine.query("SELECT COUNT(*)::int AS n FROM cms_restore_permits"))
				.rows[0],
		).toEqual({
			n: 0,
		});
	});

	it("creates a fresh workflow after a restore epoch rotates", async () => {
		const { engine, flow, start } = await fixture();
		await start();
		await engine.query("UPDATE cms_sites SET restore_epoch = 1 WHERE id = $1", [
			SITE_ONE,
		]);
		const second = await start();
		expect(second).toEqual({ jobId: `cms-${SITE_ONE}-e1-v1`, reused: false });
		expect(flow.instances.get(second.jobId)?.params).toMatchObject({
			restoreEpoch: 1,
		});
		expect(flow.restart).not.toHaveBeenCalled();
	});

	it("does not reuse an old site's version-one workflow after slug reuse", async () => {
		const { engine, flow, insertSite, start } = await fixture();
		await start();
		await engine.query("DELETE FROM cms_sites WHERE id = $1", [SITE_ONE]);
		await insertSite(SITE_TWO);
		expect(await start()).toEqual({
			jobId: `cms-${SITE_TWO}-e0-v1`,
			reused: false,
		});
		expect(flow.restart).not.toHaveBeenCalled();
	});

	it("rejects an unpinned Artifacts-backed deploy before creating a workflow", async () => {
		const { flow, activeBundle, start } = await fixture();
		await activeBundle(38, "artifacts-commit:abc");
		await expect(start()).rejects.toThrow(
			/requires sourceCommit.*Artifacts-backed bundle/,
		);
		expect(flow.create).not.toHaveBeenCalled();
	});

	it("denies admission after a deprovision receipt, before workflow creation", async () => {
		const { engine, flow, start } = await fixture();
		await engine.query(
			"INSERT INTO cms_deprovision_operations (id, organization_id, slug) VALUES ($1, 'org-one', 'acme')",
			[SITE_ONE],
		);
		await expect(start()).rejects.toThrow("permit denied");
		expect(flow.create).not.toHaveBeenCalled();
	});

	it("coalesces concurrent requests into the exact site generation", async () => {
		const { flow, activeBundle, start } = await fixture();
		await activeBundle(7, "artifacts-commit:abc");
		const input = { summary: "ship", sourceCommit: COMMIT_A };
		const [first, second] = await Promise.all([start(input), start(input)]);
		expect(first.jobId).toBe(`cms-${SITE_ONE}-e0-v8-s${COMMIT_A}`);
		expect(second.jobId).toBe(first.jobId);
		expect([first.reused, second.reused].sort()).toEqual([false, true]);
		expect(flow.restart).not.toHaveBeenCalled();
		expect(flow.instances.get(first.jobId)?.params).toMatchObject({
			nextBundleVersion: 8,
			expectedActiveVersion: 7,
			sourceCommit: COMMIT_A,
		});
	});

	it("admits only one of two concurrent source commits", async () => {
		const { flow, start } = await fixture("running");
		const results = await Promise.allSettled([
			start({ sourceCommit: COMMIT_A }),
			start({ sourceCommit: COMMIT_B }),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const rejected = results.find(
			(r) => r.status === "rejected",
		) as PromiseRejectedResult;
		expect(rejected.reason.message).toContain("already in progress");
		expect(flow.instances.size).toBe(1);
	});

	it.each([true, false])(
		"does not coalesce staging and direct activation for the same source (stage first: %s)",
		async (stageFirst) => {
			const { flow, start } = await fixture("running");
			const results = await Promise.allSettled([
				start({ sourceCommit: COMMIT_A, stageOnly: stageFirst }),
				start({ sourceCommit: COMMIT_A, stageOnly: !stageFirst }),
			]);
			expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
			expect(flow.create).toHaveBeenCalledTimes(1);
			expect(flow.create.mock.calls[0]?.[0].params).toMatchObject({
				stageOnly: stageFirst,
			});
		},
	);

	it("retains site admission through health checking after bundle activation", async () => {
		const { flow, activeBundle, start } = await fixture("running");
		const first = await start({ sourceCommit: COMMIT_A });
		await activeBundle(1, "artifacts-commit:abc");
		expect(await start({ sourceCommit: COMMIT_A })).toEqual({
			jobId: first.jobId,
			reused: true,
		});
		await expect(start({ sourceCommit: COMMIT_B })).rejects.toThrow(
			"already in progress",
		);
		expect(flow.create).toHaveBeenCalledOnce();
	});

	it("releases a staging slot held by a build superseded by a shipped build", async () => {
		const { activeBundle, start } = await fixture("running");
		await start({ sourceCommit: COMMIT_A, stageOnly: true });
		await activeBundle(2, "artifacts-commit:abc");
		expect(await start({ sourceCommit: COMMIT_B, stageOnly: true })).toEqual({
			jobId: `cms-${SITE_ONE}-e0-v3-s${COMMIT_B}`,
			reused: false,
		});
	});

	it("admits the next generation only after a terminal workflow", async () => {
		const { activeBundle, start } = await fixture("complete");
		await start();
		await activeBundle(1, null);
		expect(await start()).toEqual({
			jobId: `cms-${SITE_ONE}-e0-v2`,
			reused: false,
		});
	});

	it("reserves a fresh generation when retrying a failed deploy", async () => {
		const { flow, start } = await fixture("errored");
		await start({ sourceCommit: COMMIT_A });
		const results = await Promise.allSettled([
			start({ sourceCommit: COMMIT_A }),
			start({ sourceCommit: COMMIT_B }),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(flow.instances.size).toBe(2);
		expect([...flow.instances.keys()].some((id) => id.includes("-v2"))).toBe(
			true,
		);
	});

	it("recovers a crash between reserving the site and creating its workflow", async () => {
		const { flow, start } = await fixture("running");
		flow.create.mockRejectedValueOnce(new Error("provider unavailable"));
		await expect(start()).rejects.toThrow("provider unavailable");
		expect((await start()).jobId).toBe(`cms-${SITE_ONE}-e0-v1`);
		expect(flow.instances.size).toBe(1);
	});
});
