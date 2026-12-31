import * as candidates from "./theme-candidate";
import * as publishing from "./deploy-publish";
import { getCmsSiteById } from "@tedix/db/queries/cms-sites/records";
import {
	listOpenWorkDeployBlockCommits,
	releaseWorkDeployBlocks,
} from "@tedix/db/queries/work-items/deploy-blocks";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { NonRetryableError } from "cloudflare:workflows";
import { getSiteBuilderSandbox } from "../sandbox";
import {
	CmsUnknownProcessOutcomeError,
	withExactCmsSiteRestorePermit,
} from "./cms-restore-permit";
import {
	CMS_BUILD_OBSERVATION_GRACE_MS,
	CMS_BUILD_CONTROL_RPC_TIMEOUT_MS,
	CMS_BUILD_TIMEOUT_MS,
	runCmsSandboxBuildToCompletion,
} from "./build-runner";
import { removeDeployAttemptWorkspace } from "./deploy-attempt-workspace";
import { CMS_BUILD_PREPARATION_BUDGET_MS } from "./deploy-build";
import { processFailureMessage } from "./deploy-build-process";
import { deployStatusKey } from "./deploy-status";
import { DeployWorkflow } from "./deploy-workflow";
import { CMS_SNAPSHOT_STAGING_BUDGET_MS } from "./deploy-workflow-budgets";
import { cleanupStagedBundle } from "./deploy-staging";
import { platformThemeLock } from "./theme-dependencies";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";
import { rollbackCmsTenantBundle } from "./storage";
import { rewriteTenantLocaleConfig } from "./deploy-locale-config";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));
vi.mock("../sandbox", () => ({ getSiteBuilderSandbox: vi.fn() }));
vi.mock("@tedix/db/queries/cms-sites/records", () => ({
	getCmsSiteById: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/deploy-blocks", () => ({
	listOpenWorkDeployBlockCommits: vi.fn(),
	releaseWorkDeployBlocks: vi.fn(),
}));
vi.mock("./cms-restore-permit", () => ({
	CmsUnknownProcessOutcomeError: class CmsUnknownProcessOutcomeError extends Error {},
	withExactCmsSiteRestorePermit: vi.fn(),
}));
vi.mock("@tedix/provisioning/cms", () => ({
	listTenantBundleVersions: vi.fn(),
}));
vi.mock("./storage", () => ({
	rollbackCmsTenantBundle: vi.fn(),
	getCmsTemplateSelection: vi.fn(async () => null),
	getCmsDefaultLocale: vi.fn(async () => "en"),
	getCmsPublicBuildRoute: vi.fn(async () => ({
		publicSiteUrl: "https://acme.test",
		publicPathPrefix: "",
	})),
}));
vi.mock("./build-runner", () => ({
	CMS_BUILD_TIMEOUT_MS: 8 * 60 * 1000,
	CMS_BUILD_OBSERVATION_GRACE_MS: 10_000,
	CMS_BUILD_CONTROL_RPC_TIMEOUT_MS: 90_000,
	resolveCmsPrivacyBannerEnabled: vi.fn(async () => false),
	runCmsSandboxBuildToCompletion: vi.fn(),
}));
vi.mock("./deploy-attempt-workspace", () => ({
	createDeployAttemptWorkspace: vi.fn(async () => ({
		path: "/attempt",
		stagingAttemptId: "a1",
	})),
	clearDeployAttemptBuildOutput: vi.fn(async () => undefined),
	removeDeployAttemptWorkspace: vi.fn(async () => undefined),
}));
vi.mock("./template-sync", async (importOriginal) => ({
	...(await importOriginal<typeof import("./template-sync")>()),
	resyncTemplate: vi.fn(async () => ({ copied: [], skipped: [] })),
}));
vi.mock("./source-provenance", () => ({
	listEditablePaths: vi.fn(async () => []),
	digestEditableThemeSource: vi.fn(async () => ({
		digest: "pinned",
		fileCount: 1,
	})),
	requirePinnedEditableThemeSource: vi.fn(async () => ({
		digest: "pinned",
		fileCount: 1,
	})),
	materializeEditableThemeSource: vi.fn(),
}));
vi.mock("./node-modules-backup", () => ({
	restoreNodeModulesBackup: vi.fn(async () => ({ hit: true })),
	saveNodeModulesBackup: vi.fn(),
}));

function workflowFixture(siteId?: string) {
	const get = vi.fn(async () => null);
	const put = vi.fn(async (_key: string, _body: unknown) => undefined);
	const env = {
		CORE_DATABASE_URL: "postgres://unused/tedix",
		DB: {},
		SITE_BUILDER_STORAGE: { get, put },
		CMS_DISPATCH: {
			fetch: vi.fn((input: string, init: RequestInit) => fetch(input, init)),
		},
		ENVIRONMENT: "production",
	};
	const workflow = Object.create(DeployWorkflow.prototype) as DeployWorkflow;
	Object.defineProperty(workflow, "env", { value: env });
	Object.defineProperty(workflow, "ctx", { value: { waitUntil: vi.fn() } });
	const event = {
		instanceId: "cms-deploy-acme-test",
		payload: {
			siteId,
			restoreEpoch: 0,
			orgSlug: "acme",
			nextBundleVersion: 2,
			expectedActiveVersion: 1,
		},
	};
	return { workflow, event, env, get, put };
}
const PINNED_SITE = { siteId: "site-original", slug: "acme", restoreEpoch: 0 };
const CANNED_STEPS: Record<string, unknown> = {
	preflight: { digest: "pinned", fileCount: 1 },
	"build-theme": {
		workspace: "/attempt",
		stagingAttemptId: "a1",
		sourceDigest: "pinned",
	},
	"snapshot-theme": {
		workspace: "/attempt",
		stagingAttemptId: "a1-s1",
		fileCount: 1,
		staticCount: 0,
	},
};

/** Runs the `live` step's callback; earlier steps replay canned results. */
function stepThrough(live: string, canned: Record<string, unknown> = {}) {
	const results = { ...CANNED_STEPS, ...canned };
	return {
		do: vi.fn(
			async (
				name: string,
				_config: unknown,
				callback: () => Promise<unknown>,
			) => {
				if (name === live) return callback();
				if (name in results) return results[name];
				throw new Error(`unexpected step ${name}`);
			},
		),
	};
}

/** Counts permits held, retaining one the way the real helper does. */
function trackPermits(denied = () => false) {
	const permits = { held: 0 };
	vi.mocked(withExactCmsSiteRestorePermit).mockImplementation(
		async (_db, site, operation, options) => {
			expect(site).toEqual(PINNED_SITE);
			if (denied()) throw new Error("site closed or replaced");
			permits.held++;
			let retain = false;
			try {
				return await operation();
			} catch (error) {
				retain =
					options?.retainPermitOnUnknownProcessOutcome === true &&
					error instanceof CmsUnknownProcessOutcomeError;
				throw error;
			} finally {
				if (!retain) permits.held--;
			}
		},
	);
	return permits;
}

function execOutput(stdout: (argv: string[]) => string = () => "") {
	return vi.fn(async (argv: string[]) => ({
		output: async () => ({
			exitCode: 0,
			stdout: stdout(argv),
			stderr: "",
			timedOut: false,
			truncated: false,
		}),
	}));
}

function buildSandbox() {
	return {
		readFile: vi.fn(async () => ({
			success: true,
			content: 'i18n: { defaultLocale: "en", fallback: {} }',
		})),
		writeFile: vi.fn(async () => undefined),
		exec: execOutput(),
		getAuthoringWorkspaceState: async () => "ready",
	};
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("DeployWorkflow exact-site lifecycle", () => {
	it.each([
		{ sourceCommit: "a".repeat(40), isolated: true },
		{ isolated: false },
	])(
		"keeps the admitted execution disk stable for %j",
		async ({ isolated, ...source }) => {
			const { workflow, event, env } = workflowFixture("site-original");
			Object.assign(event.payload, source);
			vi.mocked(getSiteBuilderSandbox).mockClear();
			vi.mocked(getSiteBuilderSandbox).mockReturnValue({
				pathExists: async () => {
					throw new Error("stop at selected disk");
				},
			} as never);
			trackPermits();
			await expect(
				workflow.run(event as never, stepThrough("snapshot-theme") as never),
			).rejects.toThrow("stop at selected disk");
			expect(getSiteBuilderSandbox).toHaveBeenCalledOnce();
			expect(getSiteBuilderSandbox).toHaveBeenCalledWith(
				env,
				"acme",
				isolated ? { kind: "deploy", jobId: event.instanceId } : undefined,
			);
		},
	);

	it("fails a legacy slug-only replay before writing even the queued receipt", async () => {
		const { workflow, event, put } = workflowFixture();
		vi.mocked(withExactCmsSiteRestorePermit).mockClear();
		const step = { do: vi.fn() };
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"no pinned site ID and restore epoch",
		);
		expect(put).not.toHaveBeenCalled();
		expect(step.do).not.toHaveBeenCalled();
		expect(withExactCmsSiteRestorePermit).not.toHaveBeenCalled();
	});

	it("holds the exact-site permit through the queued R2 status write", async () => {
		const { workflow, event, put } = workflowFixture("site-original");
		const entered = deferred();
		const release = deferred();
		put.mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
		});
		const permits = trackPermits();
		const step = {
			do: vi.fn(async () => {
				throw new Error("stop after queued");
			}),
		};
		const run = workflow.run(event as never, step as never);
		await entered.promise;
		expect(permits.held).toBe(1);
		expect(put).toHaveBeenCalledWith(
			deployStatusKey(event.instanceId),
			expect.any(String),
		);
		release.resolve();
		await expect(run).rejects.toThrow("stop after queued");
		expect(permits.held).toBe(0);
	});

	it("keeps the snapshot permit while a sandbox call remains in flight after site close", async () => {
		const { workflow, event } = workflowFixture("site-original");
		const entered = deferred();
		const release = deferred();
		vi.mocked(getSiteBuilderSandbox).mockReturnValue({
			pathExists: vi.fn(async () => {
				entered.resolve();
				await release.promise;
				return false;
			}),
		} as never);
		let closed = false;
		const permits = trackPermits(() => closed);
		const run = workflow.run(
			event as never,
			stepThrough("snapshot-theme") as never,
		);
		await entered.promise;
		expect(permits.held).toBe(1);
		closed = true;
		release.resolve();
		await expect(run).rejects.toThrow("site closed");
		expect(permits.held).toBe(0);
	});

	it("waits for every started staging upload before releasing a failed snapshot permit", async () => {
		const { workflow, event, put } = workflowFixture("site-original");
		const started = deferred();
		const release = deferred();
		put.mockImplementation(async (key: string, _body: unknown) => {
			if (key.endsWith("/files/entry.mjs"))
				throw new Error("first upload failed");
			if (key.endsWith("/files/other.mjs")) {
				started.resolve();
				await release.promise;
			}
		});
		vi.mocked(getSiteBuilderSandbox).mockReturnValue({
			pathExists: vi.fn(async () => true),
			exec: execOutput(() => "entry.mjs\nother.mjs\n"),
			readFile: vi.fn(async () => ({ content: "module", size: 6 })),
		} as never);
		const permits = trackPermits();
		const run = workflow.run(
			event as never,
			stepThrough("snapshot-theme") as never,
		);
		await started.promise;
		await Promise.resolve();
		expect(permits.held).toBe(1);
		release.resolve();
		await expect(run).rejects.toThrow("first upload failed");
		expect(permits.held).toBe(0);
	});

	it.each(["cancelled", "failed"] as const)(
		"does not stage or publish a %s build with a completion marker",
		async (status) => {
			const { workflow, event } = workflowFixture("site-original");
			vi.mocked(removeDeployAttemptWorkspace).mockClear();
			vi.mocked(runCmsSandboxBuildToCompletion).mockResolvedValueOnce({
				jobId: "native-build",
				status,
				exitCode: status === "cancelled" ? 143 : 1,
				running: false,
				logTail: "[build] Complete!",
				launchLog: "",
				startedAt: 0,
				durationMs: 1,
				successMarkerDetected: true,
				message: `CMS theme build ${status}`,
			});
			vi.mocked(getSiteBuilderSandbox).mockReturnValue(buildSandbox() as never);
			trackPermits();
			const step = stepThrough("build-theme");
			await expect(workflow.run(event as never, step as never)).rejects.toThrow(
				"Build failed",
			);
			const steps = step.do.mock.calls.map(([name]) => name);
			for (const name of ["snapshot-theme", "publish-bundle"])
				expect(steps).not.toContain(name);
			expect(removeDeployAttemptWorkspace).toHaveBeenCalledWith(
				expect.anything(),
				"/attempt",
			);
		},
	);

	it("retains an orphan permit and records the native job ID when build observation is lost", async () => {
		const { workflow, event, put } = workflowFixture("site-original");
		vi.mocked(removeDeployAttemptWorkspace).mockClear();
		vi.mocked(runCmsSandboxBuildToCompletion).mockRejectedValueOnce(
			new CmsUnknownProcessOutcomeError(
				"CMS build completion observation expired; process outcome remains running",
			),
		);
		vi.mocked(getSiteBuilderSandbox).mockReturnValue(buildSandbox() as never);
		const permits = trackPermits();
		await expect(
			workflow.run(event as never, stepThrough("build-theme") as never),
		).rejects.toBeInstanceOf(NonRetryableError);
		expect(permits.held).toBe(1);
		expect(removeDeployAttemptWorkspace).not.toHaveBeenCalled();
		const allocated = put.mock.calls
			.map(([, body]) => JSON.parse(body as string) as { message?: string })
			.find((receipt) =>
				receipt.message?.startsWith("Astro build job allocated: "),
			);
		expect(allocated?.message).toMatch(
			/^Astro build job allocated: cms-deploy-acme-test-/,
		);
	});

	it("retains a permit when build workspace removal times out", async () => {
		const { workflow, event } = workflowFixture("site-original");
		vi.mocked(removeDeployAttemptWorkspace).mockClear();
		vi.mocked(removeDeployAttemptWorkspace).mockRejectedValueOnce(
			new CmsUnknownProcessOutcomeError("workspace removal outcome unknown"),
		);
		vi.mocked(getSiteBuilderSandbox).mockReturnValue({} as never);
		const permits = trackPermits();
		await expect(
			workflow.run(
				event as never,
				stepThrough("cleanup-build-workspace") as never,
			),
		).rejects.toBeInstanceOf(NonRetryableError);
		expect(permits.held).toBe(1);
		expect(removeDeployAttemptWorkspace).toHaveBeenCalledOnce();
	});

	it("rejects slow preparation before launching the native Astro process", async () => {
		const { workflow, event } = workflowFixture("site-original");
		vi.mocked(runCmsSandboxBuildToCompletion).mockClear();
		trackPermits();
		const clock = vi.spyOn(Date, "now").mockReturnValue(0);
		vi.mocked(getSiteBuilderSandbox).mockImplementationOnce(() => {
			clock.mockReturnValue(CMS_BUILD_PREPARATION_BUDGET_MS + 1);
			return buildSandbox() as never;
		});
		try {
			await expect(
				workflow.run(event as never, stepThrough("build-theme") as never),
			).rejects.toThrow(
				"CMS build preparation exceeded its budget; native build was not launched",
			);
			expect(runCmsSandboxBuildToCompletion).not.toHaveBeenCalled();
		} finally {
			clock.mockRestore();
		}
	});

	it("budgets a full pinned rebuild when snapshot output has disappeared", async () => {
		const { workflow, event, put } = workflowFixture("site-original");
		vi.mocked(runCmsSandboxBuildToCompletion).mockClear();
		vi.mocked(runCmsSandboxBuildToCompletion).mockResolvedValueOnce({
			jobId: "native-build",
			status: "complete",
			exitCode: 0,
			running: false,
			logTail: "",
			launchLog: "",
			startedAt: 0,
			durationMs: 1,
			successMarkerDetected: false,
			message: "CMS theme build complete",
		});
		const sandbox = {
			pathExists: vi.fn(async () => false),
			readFile: vi.fn(async (path: string) => ({
				success: true,
				content: path.endsWith("src/theme-release.json")
					? JSON.stringify({
							upstreamStarterRevision: "a".repeat(40),
							supportedBlocks: {},
						})
					: path.endsWith("bun.lock")
						? '{"packages":{"emdash":["emdash@1.5.0"]}}'
						: 'i18n: { defaultLocale: "en", fallback: {} }',
			})),
			writeFile: vi.fn(async () => undefined),
			exec: execOutput((argv) =>
				argv[2]?.includes("find . -name") ? "entry.mjs\n" : "",
			),
			getAuthoringWorkspaceState: async () => "ready",
		};
		vi.mocked(getSiteBuilderSandbox).mockReturnValue(sandbox as never);
		trackPermits();
		const step = stepThrough("snapshot-theme");
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"unexpected step",
		);
		const staged = put.mock.calls.find(([key]) =>
			key.endsWith("/manifest.json"),
		);
		expect(JSON.parse(String(staged?.[1]))).toMatchObject({
			release: {
				upstreamStarterRevision: "a".repeat(40),
				lockedTemplateSnapshotHash: expect.stringMatching(/^[a-f0-9]{64}$/),
				dependencyLockHash: expect.stringMatching(/^[a-f0-9]{64}$/),
				supportedBlocks: {},
			},
		});
		expect(sandbox.pathExists).toHaveBeenCalledWith(
			"/attempt/dist/server/entry.mjs",
		);
		// A fresh resolve floats the build toolchain and can emit bundles that
		// call require() inside Worker Loader isolates.
		expect(sandbox.writeFile).toHaveBeenCalledWith(
			"/attempt/bun.lock",
			platformThemeLock("tedix"),
		);
		const install = sandbox.exec.mock.calls.find(([argv]) =>
			argv[2]?.includes("bun install"),
		);
		expect(install?.[0][2]).not.toMatch(/rm -f[^&]*\bbun\.lock\b(?!b)/);
		expect(runCmsSandboxBuildToCompletion).toHaveBeenCalledOnce();
		// The Workflow step must outlive preparation plus the native build, or
		// the engine kills a step whose process is still running.
		const timeoutMs = (name: string) =>
			Number.parseInt(
				(
					step.do.mock.calls.find(([n]) => n === name)?.[1] as {
						timeout: string;
					}
				).timeout,
				10,
			) * 60_000;
		expect(timeoutMs("build-theme")).toBeGreaterThan(
			CMS_BUILD_PREPARATION_BUDGET_MS +
				CMS_BUILD_TIMEOUT_MS +
				CMS_BUILD_OBSERVATION_GRACE_MS +
				3 * CMS_BUILD_CONTROL_RPC_TIMEOUT_MS,
		);
		expect(timeoutMs("snapshot-theme")).toBeGreaterThan(
			timeoutMs("build-theme") + CMS_SNAPSHOT_STAGING_BUDGET_MS,
		);
	});

	it.each([
		"preflight",
		"build-theme",
		"snapshot-theme",
		"cleanup-build-workspace",
		"publish-bundle",
		"health-check",
		"cleanup-staging",
	])("checks the pinned site before the %s callback", async (target) => {
		const { workflow, event } = workflowFixture("site-original");
		const step = stepThrough(target, {
			"cleanup-build-workspace": { cleaned: true },
			"publish-bundle": { version: 2 },
			"health-check": { ok: true },
			"cleanup-staging": { cleaned: true },
		});
		trackPermits(() => step.do.mock.calls.some(([name]) => name === target));
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"site closed or replaced",
		);
	});
});

function jsonObject(value: unknown) {
	return { json: async () => value } as unknown as R2ObjectBody;
}

describe("cleanupStagedBundle", () => {
	it("batches large bundles and retains manifests for retry after a partial cleanup", async () => {
		const prefix = "themes/acme/staging/attempt/";
		const files = Array.from({ length: 713 }, (_, i) => `${i}.mjs`);
		const filenames = Array.from({ length: 321 }, (_, i) => `${i}.css`);
		const objects = new Map<string, unknown>([
			[`${prefix}manifest.json`, { files }],
			[`${prefix}static-manifest.json`, { filenames }],
			...files.map((file): [string, unknown] => [`${prefix}files/${file}`, {}]),
			...filenames.map((file): [string, unknown] => [
				`${prefix}static/${file}`,
				{},
			]),
		]);
		let fail = true;
		const storage = {
			get: async (key: string) =>
				objects.has(key) ? jsonObject(objects.get(key)) : null,
			delete: vi.fn(async (keys: string[]) => {
				if (keys.length > 1_000) throw new Error("R2 delete limit exceeded");
				if (fail && keys.some((key) => key.endsWith("/320.css"))) {
					fail = false;
					throw new Error("R2 unavailable");
				}
				for (const key of keys) objects.delete(key);
			}),
		} as unknown as R2Bucket;
		await expect(
			cleanupStagedBundle(storage, "acme", "attempt"),
		).rejects.toThrow("R2 unavailable");
		expect(objects.has(`${prefix}manifest.json`)).toBe(true);
		expect(objects.has(`${prefix}static-manifest.json`)).toBe(true);
		expect(await cleanupStagedBundle(storage, "acme", "attempt")).toBe(1_036);
		expect(objects.size).toBe(0);
		await cleanupStagedBundle(storage, "acme", "attempt");
	});

	it("still removes both manifests when they are malformed", async () => {
		const prefix = "themes/acme/staging/job-1/";
		const deleteObjects = vi.fn(async () => {});
		const storage = {
			get: async (key: string) =>
				key.endsWith("/manifest.json")
					? jsonObject({ files: "x" })
					: ({
							json: async () => {
								throw new SyntaxError("Unexpected token");
							},
						} as unknown as R2ObjectBody),
			delete: deleteObjects,
		} as unknown as R2Bucket;

		expect(await cleanupStagedBundle(storage, "acme", "job-1")).toBe(2);
		expect(deleteObjects).toHaveBeenCalledWith([
			`${prefix}manifest.json`,
			`${prefix}static-manifest.json`,
			`${prefix}theme-source.json`,
		]);
	});

	it("keeps only string entries from manifest arrays", async () => {
		const prefix = "themes/acme/staging/job-1/";
		const deleteObjects = vi.fn(async () => {});
		const storage = {
			get: async (key: string) =>
				jsonObject(
					key.endsWith("/manifest.json")
						? { files: ["a.mjs", 7, null] }
						: { filenames: [{}, "b.css"] },
				),
			delete: deleteObjects,
		} as unknown as R2Bucket;

		expect(await cleanupStagedBundle(storage, "acme", "job-1")).toBe(4);
		expect(deleteObjects).toHaveBeenNthCalledWith(1, [
			`${prefix}files/a.mjs`,
			`${prefix}static/b.css`,
		]);
	});
});

describe("rewriteTenantLocaleConfig", () => {
	const source = `// The template defaultLocale: "en" is replaced per tenant.
i18n: {
\tdefaultLocale: "en",
\tfallback: { de: "en", fr: "en" },
\trouting: { prefixDefaultLocale: false },
}`;

	it.each(["en", "de"])(
		"sets a %s root locale without redirect fallback routes",
		(locale) => {
			const patched = rewriteTenantLocaleConfig(source, locale);
			expect(patched).toContain(`\tdefaultLocale: "${locale}"`);
			expect(patched).toContain("fallback: {}");
			expect(patched).toContain("prefixDefaultLocale: false");
			expect(patched).toContain('// The template defaultLocale: "en"');
		},
	);

	it.each(['en"; process.exit(1); "', "de\nx", "$&", "$1"])(
		"falls back to en for the unsafe locale %j",
		(locale) => {
			const patched = rewriteTenantLocaleConfig(source, locale);
			expect(patched).toContain('\tdefaultLocale: "en",\n');
			expect(patched).not.toContain("process.exit");
		},
	);

	it("sets the root locale in starters that extend the shared config inline", () => {
		const config =
			'\ti18n: { ...platform.i18n, defaultLocale: "en", fallback: {} },';
		expect(rewriteTenantLocaleConfig(config, "de")).toBe(
			'\ti18n: { ...platform.i18n, defaultLocale: "de", fallback: {} },',
		);
	});
});

describe("deployment health activation fence", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	function healthyProbe(input: string, version: number) {
		const path = new URL(String(input)).pathname;
		const type = path.includes("/_astro/")
			? "text/css"
			: path.endsWith("/_image")
				? "image/png"
				: "text/html";
		const body =
			type === "text/html"
				? '<html><link href="/_astro/app.css"><img src="/_image?href=%2Fmedia%2Fhero.png&amp;w=100"></html>'
				: "asset";
		return new Response(body, {
			headers: {
				"content-type": type,
				"X-Tedix-Bundle-Version": String(version),
				"X-Tedix-Bundle-Etag": "published",
				"X-Tedix-Image-Transform": "images",
			},
		});
	}
	function healthFixture(firstPublication = false, publishedCommit?: string) {
		const version = firstPublication ? 1 : 2;
		const fixture = workflowFixture("site-original");
		const probe = fixture.env.CMS_DISPATCH.fetch.mockImplementation(
			async (url) => healthyProbe(url, version),
		);
		if (firstPublication)
			fixture.event.payload.expectedActiveVersion = null as any;
		vi.mocked(withExactCmsSiteRestorePermit).mockImplementation(
			async (_db, _site, operation) => operation(),
		);
		vi.mocked(listTenantBundleVersions).mockResolvedValue([
			{ version, etag: "published", isActive: true },
		] as any);
		vi.mocked(rollbackCmsTenantBundle)
			.mockClear()
			.mockResolvedValue({
				rolledBack: true,
			} as any);
		const step = {
			do: vi.fn(
				async (
					name: string,
					config: { retries: { limit: number } },
					callback: () => Promise<unknown>,
				) => {
					if (name === "health-check") {
						// Model the Workflow engine's declared retry limit; terminal errors bypass it.
						for (let attempt = 0; ; attempt++) {
							try {
								return await callback();
							} catch (error) {
								if (
									error instanceof NonRetryableError ||
									attempt >= config.retries.limit
								)
									throw error;
							}
						}
					}
					if (name === "publish-bundle")
						return {
							sourceRevision: publishedCommit && {
								kind: "artifacts_commit",
								value: publishedCommit,
							},
							version,
							etag: "published",
							staticFilenames: ["app.css"],
						};
					if (name === "record-live-theme") return callback();
					return CANNED_STEPS[name];
				},
			),
		};
		const run = () =>
			fixture.workflow.run(fixture.event as never, step as never);
		return { ...fixture, probe, run };
	}
	it("records only theme commits contained in the healthy published bundle for its owning organization", async () => {
		const head = "a".repeat(40);
		const ancestor = "b".repeat(40);
		const { env, run } = healthFixture(false, head);
		const log = vi.fn().mockResolvedValue([{ hash: head }, { hash: ancestor }]);
		Object.assign(env, { ARTIFACTS: { get: async () => ({ log }) } });
		vi.mocked(getCmsSiteById).mockResolvedValue({
			slug: "acme",
			organizationId: "site-owner",
		} as Awaited<ReturnType<typeof getCmsSiteById>>);
		vi.mocked(listOpenWorkDeployBlockCommits).mockResolvedValue([
			ancestor,
			"c".repeat(40),
		]);
		await run();
		expect(log).toHaveBeenCalledWith(expect.objectContaining({ ref: head }));
		expect(releaseWorkDeployBlocks).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				orgId: "site-owner",
				surface: "acme cms theme",
				liveCommits: [head, ancestor],
			}),
		);
	});

	function fakeAbortTimeout() {
		vi.useFakeTimers();
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), ms);
			return controller.signal;
		});
	}
	function completed(put: ReturnType<typeof workflowFixture>["put"]) {
		return put.mock.calls
			.map((call) => JSON.parse(String(call[1])))
			.some((entry) => entry.phase === "complete");
	}
	it.each([
		{ firstPublication: true, version: 1, delay: 64_000 },
		{ firstPublication: false, version: 2, delay: 45_000 },
	])(
		"waits for a healthy cold response after $delay ms",
		async ({ firstPublication, version, delay }) => {
			const { run, probe, put } = healthFixture(firstPublication);
			fakeAbortTimeout();
			probe.mockImplementationOnce(
				(url) =>
					new Promise((resolve) => {
						setTimeout(() => resolve(healthyProbe(url, version)), delay);
					}),
			);
			const result = expect(run()).resolves.toMatchObject({
				version,
				etag: "published",
			});
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(completed(put)).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await result;
			expect(rollbackCmsTenantBundle).not.toHaveBeenCalled();
		},
	);
	it.each([503, 504])(
		"retries first-publication HTTP %s once",
		async (status) => {
			const { run, probe } = healthFixture(true);
			probe.mockResolvedValueOnce(new Response(null, { status }));
			await expect(run()).resolves.toMatchObject({ version: 1 });
		},
	);
	it.each([
		[404, 1],
		[500, 1],
		[503, 2],
	])(
		"terminates first-publication HTTP %i after %i probes",
		async (status, attempts) => {
			const { run, probe, put } = healthFixture(true);
			probe.mockResolvedValue(new Response(null, { status }));
			await expect(run()).rejects.toThrow(`HTTP ${status}`);
			expect(probe).toHaveBeenCalledTimes(attempts);
			expect(
				JSON.parse(String(put.mock.calls.at(-1)?.[1])).details,
			).toMatchObject({ phase: "health-check", firstVersion: true });
			expect(rollbackCmsTenantBundle).not.toHaveBeenCalled();
		},
	);

	it("exhausts first-init abort retries at two bounded 90-second probes", async () => {
		const { run, probe } = healthFixture(true);
		fakeAbortTimeout();
		probe.mockImplementation(
			async (_url, init) =>
				new Promise<Response>((_resolve, reject) =>
					init?.signal?.addEventListener(
						"abort",
						() => reject(new DOMException("aborted", "AbortError")),
						{ once: true },
					),
				),
		);
		const result = expect(run()).rejects.toThrow("HTTP 504");
		await vi.advanceTimersByTimeAsync(89_999);
		expect(probe).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(90_001);
		await result;
		expect(probe).toHaveBeenCalledTimes(2);
	});
	it.each(["abort rejection", "late success"])(
		"expires the probe at 50 seconds and rolls back once after %s",
		async (mode) => {
			const { run, probe, put } = healthFixture();
			fakeAbortTimeout();
			probe.mockImplementation(
				async (url, init) =>
					new Promise<Response>((resolve, reject) => {
						if (mode === "abort rejection") {
							init?.signal?.addEventListener(
								"abort",
								() => reject(new DOMException("aborted", "AbortError")),
								{ once: true },
							);
						} else {
							setTimeout(() => resolve(healthyProbe(url, 2)), 50_001);
						}
					}),
			);
			const result = expect(run()).rejects.toThrow("HTTP 504");
			await vi.advanceTimersByTimeAsync(49_999);
			expect(rollbackCmsTenantBundle).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2);
			await result;
			expect(probe).toHaveBeenCalledTimes(1);
			expect(rollbackCmsTenantBundle).toHaveBeenCalledTimes(1);
			expect(
				vi.mocked(rollbackCmsTenantBundle).mock.calls.at(-1)?.[2],
			).toMatchObject({ failedVersion: 2, previousVersion: 1 });
			expect(completed(put)).toBe(false);
		},
	);
	it.each([
		{ firstPublication: true, version: 2, etag: "published" },
		{ firstPublication: false, version: 2, etag: "changed" },
	])(
		"does not certify changed activation %j",
		async ({ firstPublication, version, etag }) => {
			const { run, probe, put } = healthFixture(firstPublication);
			if (firstPublication)
				probe.mockResolvedValueOnce(new Response(null, { status: 503 }));
			vi.mocked(listTenantBundleVersions).mockResolvedValue([
				{ version, etag, isActive: true },
			] as any);
			await expect(run()).rejects.toThrow("rollback skipped");
			expect(rollbackCmsTenantBundle).not.toHaveBeenCalled();
			expect(completed(put)).toBe(false);
		},
	);
	it.each([
		{ result: { rolledBack: true }, rollback: "succeeded" },
		{ result: { rolledBack: false }, rollback: "conflict" },
		{
			result: { rolledBack: false, error: "provider unavailable" },
			rollback: "failed",
		},
	])(
		"persists structured health failure with rollback $rollback",
		async ({ result, rollback }) => {
			const { run, probe, event, put } = healthFixture();
			vi.mocked(rollbackCmsTenantBundle).mockResolvedValueOnce(result);
			probe.mockResolvedValue(new Response(null, { status: 500 }));
			await expect(run()).rejects.toThrow("Health check failed");
			const final = JSON.parse(String(put.mock.calls.at(-1)?.[1]));
			expect(final.details).toMatchObject({
				phase: "health-check",
				code: "PROBE_HTTP_FAILED",
				retryable: false,
				rollback,
				correlationId: event.instanceId,
			});
			expect(final.details.rollbackError).toBeUndefined();
		},
	);
});

describe("staged candidate workflow", () => {
	it.each(["none", "storage", "permit", "workflow"])(
		"completes without activation when cleanup fault is %s",
		async (fault) => {
			const { workflow, event, env, put } = workflowFixture("site-original");
			const deleteObjects = vi.fn(async () => {
				if (fault === "storage") throw new Error("R2 unavailable");
			});
			Object.assign(env.SITE_BUILDER_STORAGE, { delete: deleteObjects });
			let cleaning = false;
			Object.assign(event.payload, {
				stageOnly: true,
				sourceCommit: "a".repeat(40),
			});
			vi.mocked(withExactCmsSiteRestorePermit).mockImplementation(
				async (_db, _site, run) => {
					if (cleaning && fault === "permit")
						throw new Error("site closed or replaced");
					return run();
				},
			);
			const stage = vi
				.spyOn(candidates, "stageThemeCandidate")
				.mockResolvedValue({
					version: 2,
					etag: "candidate",
					id: event.instanceId,
				} as never);
			const publish = vi.spyOn(publishing, "publishStagedCmsBundle");
			const step = {
				do: vi.fn(
					async (
						name: string,
						_options: unknown,
						run: () => Promise<unknown>,
					) => {
						if (name === "stage-candidate") return run();
						if (name === "cleanup-staging") {
							cleaning = true;
							if (fault === "workflow")
								throw new Error("Workflow step timed out");
							return run();
						}
						return {
							workspace: "/attempt",
							stagingAttemptId: "snapshot",
							fileCount: 1,
							staticCount: 0,
						};
					},
				),
			};
			try {
				expect(await workflow.run(event as never, step as never)).toMatchObject(
					{
						candidateId: event.instanceId,
					},
				);
				expect(stage).toHaveBeenCalledOnce();
				expect(cleaning).toBe(true);
				expect(deleteObjects).toHaveBeenCalledTimes(
					fault === "permit" || fault === "workflow" ? 0 : 1,
				);
				expect(JSON.parse(String(put.mock.calls.at(-1)?.[1]))).toMatchObject({
					phase: "staged",
					status: "complete",
				});
				expect(publish).not.toHaveBeenCalled();
				expect(step.do.mock.calls.map((call) => call[0])).not.toContain(
					"health-check",
				);
			} finally {
				stage.mockRestore();
				publish.mockRestore();
			}
		},
	);

	it("activates the original candidate inputs and propagates a lost predecessor race without rebuilding", async () => {
		const { workflow, event } = workflowFixture("site-original");
		Object.assign(event.payload, {
			candidateId: "cms-candidate",
			nextBundleVersion: 9,
			expectedActiveVersion: 8,
		});
		vi.mocked(withExactCmsSiteRestorePermit).mockImplementation(
			async (_db, _site, run) => run(),
		);
		const read = vi.spyOn(candidates, "readThemeCandidate").mockResolvedValue({
			siteId: "site-original",
			restoreEpoch: 0,
			version: 2,
			expectedActiveVersion: 1,
			stagingAttemptId: "original-snapshot",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		} as never);
		const publish = vi
			.spyOn(publishing, "publishStagedCmsBundle")
			.mockRejectedValue(new Error("lost the active-version compare-and-swap"));
		const step = {
			do: vi.fn(
				async (_name: string, _options: unknown, run: () => Promise<unknown>) =>
					run(),
			),
		};
		try {
			await expect(workflow.run(event as never, step as never)).rejects.toThrow(
				"compare-and-swap",
			);
			expect(publish).toHaveBeenCalledWith(
				expect.objectContaining({
					nextBundleVersion: 9,
					expectedActiveVersion: 1,
					stagingAttemptId: "original-snapshot",
				}),
			);
			expect(step.do.mock.calls.map((call) => call[0])).not.toContain(
				"build-theme",
			);
		} finally {
			read.mockRestore();
			publish.mockRestore();
		}
	});
});

describe("processFailureMessage", () => {
	it("keeps a 1 MB install failure within 4 KB, ending with the last stderr lines", () => {
		const stderr = `${"npm warn noisy line\n".repeat(52_000)}error: last line\n`;
		const message = processFailureMessage(
			"Dependency install failed: ",
			stderr,
		);
		expect(new TextEncoder().encode(message).length).toBeLessThanOrEqual(4096);
		expect(message.startsWith("Dependency install failed: ")).toBe(true);
		expect(message.endsWith("error: last line\n")).toBe(true);
	});
});
