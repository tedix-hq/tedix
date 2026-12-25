import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vite-plus/test";
import { getActiveCmsSiteForPermit } from "./cms-restore-permit";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";
import {
	destroyPinnedCmsBuilderSandbox,
	stopPinnedCmsBuilderSandbox,
} from "./sandbox-recovery";

vi.mock("./cms-restore-permit", () => ({ getActiveCmsSiteForPermit: vi.fn() }));
vi.mock("@tedix/provisioning/cms", () => ({
	listTenantBundleVersions: vi.fn(),
}));

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const ACTIVE_COMMIT = "a".repeat(40);
const FAILED_COMMIT = "c".repeat(40);
const ETAG = "b".repeat(64);
const pins = {
	orgSlug: "tedix-landing",
	expectedSiteId: SITE_ID,
	expectedVersion: 72,
	expectedBundleEtag: ETAG,
	expectedSourceCommit: ACTIVE_COMMIT,
	expectedFailedSourceCommit: FAILED_COMMIT,
	proofJobId: `cms-${SITE_ID}-e0-v73-s${FAILED_COMMIT}`,
	confirmMayInterruptInFlightBuild: true as const,
	reason: "Builder control channel is unresponsive after a failed build",
};
const forcePins = { ...pins, confirmLoseBuilderDrafts: true as const };
const activeSite = { siteId: SITE_ID, slug: pins.orgSlug, restoreEpoch: 0 };
const activeBundle = {
	version: 72,
	etag: ETAG,
	isActive: true,
	deployedAt: "2026-12-01T00:00:00.000Z",
	summary: null,
	sourceRevision: { kind: "artifacts_commit" as const, value: ACTIVE_COMMIT },
};
const changedSource = { ...activeBundle.sourceRevision, value: "d".repeat(40) };
const readSite = vi.mocked(getActiveCmsSiteForPermit);
const listBundles = vi.mocked(listTenantBundleVersions);

function fixture() {
	readSite.mockReset().mockResolvedValue(activeSite);
	listBundles.mockReset().mockResolvedValue([activeBundle]);
	const destroy = vi.fn(async () => undefined);
	const getSandboxForOrg = vi.fn(() => ({ destroy }));
	const get = vi.fn(async () => ({ name: "cms-theme-tedix-landing" }));
	const bundle = {
		mainModule: "entry.mjs",
		modules: { "entry.mjs": { js: "export default {}" } },
	};
	const bucketGet = vi.fn(
		async () => new Response(Uint8Array.from(gzipSync(JSON.stringify(bundle)))),
	);
	const receipt = {
		jobId: pins.proofJobId,
		orgSlug: pins.orgSlug,
		phase: "failed",
		status: "failed",
		history: [
			{
				phase: "preflight",
				status: "complete",
				details: { sourceFileCount: 44 },
			},
		],
	};
	const storageGet = vi.fn(async () => ({
		size: 200,
		text: async () => JSON.stringify(receipt),
	}));
	const getDeployStatus = vi.fn(async () => ({
		jobId: pins.proofJobId,
		status: "errored",
	}));
	const input = {
		pins,
		currentOrgSlug: pins.orgSlug,
		isPlatformAdmin: true,
		db: {} as CmsDatabase,
		bundlesBucket: { get: bucketGet } as unknown as R2Bucket,
		storage: { get: storageGet } as unknown as R2Bucket,
		artifacts: { get } as never,
		getDeployStatus,
		getSandboxForOrg: getSandboxForOrg as never,
	};
	return {
		input,
		destroy,
		getSandboxForOrg,
		get,
		bucketGet,
		storageGet,
		bundle,
		receipt,
	};
}

describe("stopPinnedCmsBuilderSandbox", () => {
	it("stops only the exact tenant after matching active D1, R2 and Artifacts source", async () => {
		const f = fixture();
		const result = await stopPinnedCmsBuilderSandbox(f.input);
		expect(result.status).toBe("stop_requested");
		expect(result.message).toMatch(/container exit was not observed/);
		expect(f.getSandboxForOrg).toHaveBeenCalledWith(pins.orgSlug);
		expect(f.destroy).toHaveBeenCalledOnce();
		expect(f.bucketGet).toHaveBeenCalledWith(
			"tedix-landing/v72/__tedix_packed_bundle.json.gz",
		);
		expect(f.get).toHaveBeenCalledWith("cms-theme-tedix-landing");
		expect(f.storageGet).toHaveBeenCalledWith(
			`themes/deploy-status/${pins.proofJobId}.json`,
		);
		expect(f.input.getDeployStatus).toHaveBeenCalledWith(pins.proofJobId);
	});

	it.each([
		["platform admin authority", { isPlatformAdmin: false }, /Platform admin/],
		[
			"interruption consent",
			{ pins: { ...pins, confirmMayInterruptInFlightBuild: false } as never },
			/Explicit acknowledgment/,
		],
		[
			"the authenticated tenant",
			{ pins: { ...pins, orgSlug: "other-site" } },
			/slug must match/,
		],
	])("requires %s before reading or stopping", async (_, change, error) => {
		const f = fixture();
		await expect(
			stopPinnedCmsBuilderSandbox({ ...f.input, ...change }),
		).rejects.toThrow(error);
		expect(readSite).not.toHaveBeenCalled();
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it("refuses a replaced site", async () => {
		const f = fixture();
		readSite.mockResolvedValue({
			...activeSite,
			siteId: "22222222-2222-4222-8222-222222222222",
		});
		await expect(stopPinnedCmsBuilderSandbox(f.input)).rejects.toThrow(
			/site identity changed/,
		);
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it.each([
		["version", { version: 71 }],
		["etag", { etag: "c".repeat(64) }],
		["source commit", { sourceRevision: changedSource }],
	])("refuses a changed active bundle %s", async (_, change) => {
		const f = fixture();
		listBundles.mockResolvedValue([{ ...activeBundle, ...change }]);
		await expect(stopPinnedCmsBuilderSandbox(f.input)).rejects.toThrow(
			/active bundle or Artifacts source changed/,
		);
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it("refuses a malformed compressed bundle", async () => {
		const f = fixture();
		f.bundle.mainModule = "missing.mjs";
		await expect(stopPinnedCmsBuilderSandbox(f.input)).rejects.toThrow(
			/malformed compressed bundle/,
		);
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it("refuses recovery when the Artifacts repo is unavailable", async () => {
		const f = fixture();
		f.get.mockRejectedValue(new Error("repository unavailable"));
		await expect(stopPinnedCmsBuilderSandbox(f.input)).rejects.toThrow(
			/repository unavailable/,
		);
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it.each([
		["a different job", { jobId: "different-job" }],
		["a different tenant", { orgSlug: "other-site" }],
		["a nonterminal status", { status: "running" }],
		[
			"an incomplete preflight",
			{ history: [{ phase: "preflight", status: "running", details: {} }] },
		],
	])("rejects a receipt with %s", async (_, change) => {
		const f = fixture();
		Object.assign(f.receipt, change);
		await expect(stopPinnedCmsBuilderSandbox(f.input)).rejects.toThrow(
			/Deploy proof does not show/,
		);
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it.each([
		[
			"bundle version",
			{ proofJobId: `cms-${SITE_ID}-e0-v74-s${FAILED_COMMIT}` },
			/does not match/,
		],
		[
			"restore epoch",
			{ proofJobId: `cms-${SITE_ID}-e1-v73-s${FAILED_COMMIT}` },
			/does not belong/,
		],
		[
			"source commit",
			{ expectedFailedSourceCommit: "d".repeat(40) },
			/does not match/,
		],
	])("rejects a proof job with a different %s", async (_, change, error) => {
		const f = fixture();
		await expect(
			stopPinnedCmsBuilderSandbox({
				...f.input,
				pins: { ...pins, ...change },
			}),
		).rejects.toThrow(error);
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it.each([
		[
			"restore epoch",
			() => readSite.mockResolvedValue({ ...activeSite, restoreEpoch: 1 }),
		],
		[
			"active source",
			() =>
				listBundles.mockResolvedValue([
					{ ...activeBundle, sourceRevision: changedSource },
				]),
		],
	])(
		"refuses to stop if the %s changes during proof lookup",
		async (_, change) => {
			const f = fixture();
			f.input.getDeployStatus.mockImplementation(async () => {
				change();
				return { jobId: pins.proofJobId, status: "errored" };
			});
			await expect(stopPinnedCmsBuilderSandbox(f.input)).rejects.toThrow(
				/changed before Builder recovery/,
			);
			expect(f.getSandboxForOrg).not.toHaveBeenCalled();
		},
	);
});

describe("destroyPinnedCmsBuilderSandbox", () => {
	it("requests force-destroy for the pinned tenant without claiming exit", async () => {
		const f = fixture();
		const result = await destroyPinnedCmsBuilderSandbox({
			...f.input,
			pins: forcePins,
		});
		expect(result.status).toBe("destroy_rpc_completed");
		expect(result.message).toMatch(/verify the exact provider instance exited/);
		expect(f.getSandboxForOrg).toHaveBeenCalledWith(pins.orgSlug);
		expect(f.destroy).toHaveBeenCalledOnce();
	});

	it("requires draft-loss consent before reading or force-destroying", async () => {
		const f = fixture();
		await expect(
			destroyPinnedCmsBuilderSandbox({
				...f.input,
				pins: { ...forcePins, confirmLoseBuilderDrafts: false } as never,
			}),
		).rejects.toThrow(/draft loss/);
		expect(readSite).not.toHaveBeenCalled();
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});

	it("refuses to force-destroy while the proved Workflow is still active", async () => {
		const f = fixture();
		f.input.getDeployStatus.mockResolvedValue({
			jobId: pins.proofJobId,
			status: "running",
		});
		await expect(
			destroyPinnedCmsBuilderSandbox({ ...f.input, pins: forcePins }),
		).rejects.toThrow(/Workflow is active/);
		expect(f.getSandboxForOrg).not.toHaveBeenCalled();
	});
});

describe("sandbox recovery RPC failures", () => {
	it.each([
		[
			"stop",
			(input: ReturnType<typeof fixture>["input"]) =>
				stopPinnedCmsBuilderSandbox({ ...input, stopTimeoutMs: 10 }),
		],
		[
			"force-destroy",
			(input: ReturnType<typeof fixture>["input"]) =>
				destroyPinnedCmsBuilderSandbox({
					...input,
					pins: forcePins,
					destroyTimeoutMs: 10,
				}),
		],
	])(
		"reports uncertainty when the %s RPC times out or rejects",
		async (_, recover) => {
			const f = fixture();
			f.destroy
				.mockImplementationOnce(() => new Promise<undefined>(() => undefined))
				.mockRejectedValueOnce(new Error("provider connection lost"));
			for (const failure of ["timeout", "rejection"]) {
				const result = await recover(f.input);
				expect(result.status, failure).toBe("uncertain");
				expect(result.message, failure).toMatch(/Do not repeat/);
			}
			expect(f.destroy).toHaveBeenCalledTimes(2);
		},
	);
});
