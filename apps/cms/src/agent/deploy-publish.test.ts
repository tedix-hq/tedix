import { checkLiveThemeCompatibility } from "./theme-content-compatibility";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { uploadTenantBundle } from "@tedix/provisioning/cms";
import { themeCandidateEtag } from "@tedix/provisioning/cms-theme-candidate";
import type { AppBindings } from "../types";
import {
	reclaimCmsBundleRetentionPermits,
	withExactCmsSiteRestorePermit,
} from "./cms-restore-permit";
import { publishStagedCmsBundle } from "./deploy-publish";

vi.mock("./theme-content-compatibility", () => ({
	checkLiveThemeCompatibility: vi.fn(async () => undefined),
}));

vi.mock("@tedix/provisioning/cms", async (original) => ({
	...(await original<typeof import("@tedix/provisioning/cms")>()),
	uploadTenantBundle: vi.fn(),
}));
vi.mock("./cms-restore-permit", () => ({
	reclaimCmsBundleRetentionPermits: vi.fn(async () => 0),
	withExactCmsSiteRestorePermit: vi.fn(),
}));

const stage = "themes/site-a/staging/attempt-1";
const releaseKey = "site-a/v7/theme-release.json";
const assetKey = "static/site-a/asset.woff2";

function bucket() {
	const objects = new Map<string, string | ArrayBuffer>();
	return {
		objects,
		get: vi.fn(async (key: string) => {
			const body = objects.get(key);
			return body === undefined ? null : new Response(body);
		}),
		put: vi.fn(async (key: string, body: string | ArrayBuffer) => {
			objects.set(key, body);
		}),
	};
}

describe("publishStagedCmsBundle restore fence", () => {
	beforeEach(() => vi.resetAllMocks());

	function fixture(staticFilenames = ["asset.woff2"]) {
		const sourceRevision = {
			kind: "editable_source_digest" as const,
			value: "a".repeat(64),
		};
		const release = {
			version: 1,
			templateSlug: "marketing",
			upstreamStarterRevision: "b".repeat(40),
			lockedTemplateSnapshotHash: "c".repeat(64),
			dependencyLockHash: "d".repeat(64),
			supportedBlocks: { hero: [1] },
		};
		const staging = bucket();
		const bundles = bucket();
		staging.objects.set(
			`${stage}/manifest.json`,
			JSON.stringify({
				mainModule: "entry.mjs",
				files: ["entry.mjs"],
				sourceRevision,
				release,
			}),
		);
		staging.objects.set(`${stage}/files/entry.mjs`, "entry");
		staging.objects.set(
			`${stage}/static-manifest.json`,
			JSON.stringify({ filenames: staticFilenames }),
		);
		for (const name of staticFilenames)
			staging.objects.set(`${stage}/static/${name}`, "asset");

		const released = vi.fn();
		vi.mocked(withExactCmsSiteRestorePermit).mockImplementation(
			async (_db, _site, operation) => operation().finally(released),
		);
		const record = vi.fn(async () => {});
		const db = {} as D1Database;
		const input = {
			env: {
				DB: db,
				SITE_BUILDER_STORAGE: staging,
				BUNDLES_BUCKET: bundles,
			} as unknown as AppBindings,
			orgSlug: "site-a",
			site: { siteId: "site-a-id", slug: "site-a", restoreEpoch: 0 },
			stagingAttemptId: "attempt-1",
			summary: "Theme update",
			jobId: "job-1",
			nextBundleVersion: 7,
			expectedActiveVersion: 6,
			record,
		};
		const uploaded = {
			humanAuthority: "unchanged" as const,
			slug: "site-a",
			version: 7,
			etag: "etag-7",
			r2Prefix: "site-a/v7/",
			mainModule: "entry.mjs",
			modules: ["entry.mjs"],
			deployedAt: "2026-09-29T00:00:00.000Z",
			sourceRevision,
		};
		vi.mocked(uploadTenantBundle).mockResolvedValue(uploaded);
		return { input, db, staging, bundles, record, release, released, uploaded };
	}

	it("rejects a changed signed candidate before activation", async () => {
		const { input } = fixture();
		await expect(
			publishStagedCmsBundle({
				...input,
				expectedCandidateEtag: "0".repeat(64),
			}),
		).rejects.toThrow("Candidate bundle digest changed");
		expect(uploadTenantBundle).not.toHaveBeenCalled();
	});

	it("never activates when the renderer cannot support live content", async () => {
		const { input } = fixture();
		vi.mocked(checkLiveThemeCompatibility).mockRejectedValueOnce(
			new Error("unsupported hero@2"),
		);
		await expect(publishStagedCmsBundle(input)).rejects.toThrow(
			"unsupported hero@2",
		);
		expect(uploadTenantBundle).not.toHaveBeenCalled();
	});

	it("records a first release without reading an uninitialized site", async () => {
		const { input, bundles } = fixture();
		await publishStagedCmsBundle({ ...input, expectedActiveVersion: null });
		expect(checkLiveThemeCompatibility).not.toHaveBeenCalled();
		expect(bundles.objects.has(releaseKey)).toBe(true);
		expect(uploadTenantBundle).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ expectedActiveVersion: null }),
		);
	});

	it("rejects a queued build when the site fence is closed before reservation", async () => {
		const { input, db, staging, bundles, record } = fixture();
		vi.mocked(withExactCmsSiteRestorePermit).mockRejectedValueOnce(
			new Error("CMS restore permit denied for site site-a"),
		);

		await expect(publishStagedCmsBundle(input)).rejects.toThrow(
			"CMS restore permit denied",
		);
		expect(withExactCmsSiteRestorePermit).toHaveBeenCalledWith(
			expect.objectContaining({ $client: db }),
			input.site,
			expect.any(Function),
		);
		expect(staging.get).not.toHaveBeenCalled();
		expect(uploadTenantBundle).not.toHaveBeenCalled();
		expect(bundles.put).not.toHaveBeenCalled();
		expect(record).not.toHaveBeenCalled();
	});

	it("persists the signed release before activation and holds the permit through the receipt", async () => {
		const { input, bundles, record, release, released, uploaded } = fixture();
		const upload = Promise.withResolvers<typeof uploaded>();
		const receipt = Promise.withResolvers<void>();
		vi.mocked(uploadTenantBundle).mockReturnValueOnce(upload.promise);
		record.mockReturnValueOnce(receipt.promise);
		const expectedCandidateEtag = await themeCandidateEtag({
			"entry.mjs": { js: "entry" },
		});
		const publishing = publishStagedCmsBundle({
			...input,
			expectedCandidateEtag,
		});
		await vi.waitFor(() => expect(uploadTenantBundle).toHaveBeenCalledOnce());
		expect(checkLiveThemeCompatibility).toHaveBeenCalledWith(
			input.env,
			"site-a",
			release,
		);
		expect(reclaimCmsBundleRetentionPermits).toHaveBeenCalledWith(
			expect.objectContaining({ $client: input.env.DB }),
			input.site,
		);
		expect(uploadTenantBundle).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ expectedActiveVersion: 6, version: 7 }),
		);
		expect(bundles.objects.get(assetKey)).toEqual(
			new TextEncoder().encode("asset").buffer,
		);
		expect(JSON.parse(String(bundles.objects.get(releaseKey)))).toEqual({
			...release,
			sourceRevision: uploaded.sourceRevision,
		});
		expect(released).not.toHaveBeenCalled();
		expect(record).not.toHaveBeenCalled();

		upload.resolve(uploaded);
		await vi.waitFor(() =>
			expect(record).toHaveBeenCalledWith(
				"publish-bundle",
				"complete",
				expect.any(String),
				expect.objectContaining({ version: 7 }),
			),
		);
		expect(released).not.toHaveBeenCalled();
		receipt.resolve();
		await publishing;
		expect(released).toHaveBeenCalledOnce();
	});

	it("waits for a delayed sibling static upload before releasing a failed publish", async () => {
		const { input, bundles, record, released } = fixture([
			"asset.woff2",
			"other.woff2",
		]);
		const second = Promise.withResolvers<void>();
		bundles.put.mockImplementation(async (key, body) => {
			if (key === assetKey) throw new Error("first upload failed");
			await second.promise;
			bundles.objects.set(key, body);
		});

		const publishing = publishStagedCmsBundle(input);
		const outcome = expect(publishing).rejects.toThrow("first upload failed");
		await vi.waitFor(() =>
			expect(bundles.put).toHaveBeenCalledWith(
				"static/site-a/other.woff2",
				expect.any(ArrayBuffer),
			),
		);
		expect(released).not.toHaveBeenCalled();
		second.resolve();
		await outcome;
		expect(released).toHaveBeenCalledOnce();
		expect(uploadTenantBundle).not.toHaveBeenCalled();
		expect(record).not.toHaveBeenCalled();
	});

	it.each([
		["static/asset.woff2", "STATIC_ASSET_MISSING"],
		["static-manifest.json", "STATIC_MANIFEST_MISSING"],
	])("prevents activation when staging lacks %s", async (path, code) => {
		const { input, staging } = fixture();
		staging.objects.delete(`${stage}/${path}`);
		await expect(publishStagedCmsBundle(input)).rejects.toMatchObject({ code });
		expect(uploadTenantBundle).not.toHaveBeenCalled();
	});

	it.each([
		[assetKey, null, "STATIC_ASSET_MISSING"],
		[assetKey, "wrong", "STATIC_ASSET_MISMATCH"],
		[releaseKey, "corrupt", "THEME_RELEASE_INVALID"],
	] as const)(
		"prevents activation when %s reads back as %s",
		async (key, value, code) => {
			const { input, bundles } = fixture();
			bundles.put.mockImplementation(async (path, body) => {
				const stored = path === key ? value : body;
				if (stored !== null) bundles.objects.set(path, stored);
			});
			await expect(publishStagedCmsBundle(input)).rejects.toMatchObject({
				code,
			});
			expect(uploadTenantBundle).not.toHaveBeenCalled();
		},
	);
});
