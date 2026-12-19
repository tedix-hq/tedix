import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createHash } from "node:crypto";

const authority = vi.hoisted(() => ({
	getCmsSiteBySlug: vi.fn(),
	listTenantBundles: vi.fn(),
}));
const capturePause = vi.hoisted(() => ({
	abort: vi.fn(),
	claim: vi.fn(),
	confirm: vi.fn(),
	assert: vi.fn(),
	release: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: vi.fn(() => ({})) }));
vi.mock("@tedix/db/query-client", () => ({
	createDbQueryClient: vi.fn(() => ({})),
}));
vi.mock("@tedix/db/queries/cms-restore-fences/capture-cron-pauses", () => ({
	abortCmsCaptureCronPause: capturePause.abort,
	claimCmsCaptureCronPause: capturePause.claim,
	confirmCmsCaptureCronPause: capturePause.confirm,
	assertCmsCaptureCronPause: capturePause.assert,
	releaseCmsCaptureCronPause: capturePause.release,
}));
vi.mock("@tedix/db/queries/cms-sites/records", () => ({
	getCmsSiteBySlug: authority.getCmsSiteBySlug,
}));
vi.mock("@tedix/db/queries/tenant-bundles", () => ({
	listTenantBundles: authority.listTenantBundles,
}));
vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
import { captureCmsRecovery } from "./cms-recovery-capture";
import {
	CMS_RECOVERY_DIGEST_ALGORITHM,
	isCmsRecoveryControl,
	isCmsRecoveryManifest,
	type CmsRecoveryControl,
} from "./cms-recovery-manifest";
import {
	purgeCmsRecoveryObjects,
	readVerifiedCmsRecoveryCapture,
} from "./cms-recovery-storage";
import { CmsRecoveryWorkflow } from "./cms-recovery-workflow";

const identity = { siteId: "site-1", slug: "site", captureId: "capture-1" };
const control: CmsRecoveryControl = {
	version: 1,
	...identity,
	createdAt: "2026-09-29T00:00:00.000Z",
	state: "queued",
};
const prefix = "recovery/site-1/capture-1/";
const controlKey = `${prefix}control.json`;
const databaseDigest = "a".repeat(64);
const day = 24 * 60 * 60 * 1000;

type Snapshot = { bookmark: string; databaseDigest: string };

/** Map-backed R2 bucket holding JSON strings. */
function memoryStorage(
	objects = new Map([[controlKey, JSON.stringify(control)]]),
) {
	return {
		objects,
		put: vi.fn(async (key: string, value: string) => {
			objects.set(key, value);
			return {};
		}),
		get: vi.fn(async (key: string) => {
			const value = objects.get(key);
			return value === undefined
				? null
				: { json: async () => JSON.parse(value) };
		}),
	};
}

function captureEnv(
	snapshot: () => Promise<Snapshot>,
	storage = memoryStorage(),
) {
	return {
		PLATFORM_DB: {},
		DB_DO: {
			idFromName: (slug: string) => slug,
			get: () => ({ captureRecoverySnapshot: snapshot }),
		},
		RECOVERY_STORAGE: storage,
		CF_ACCOUNT_ID: "account",
		CLOUDFLARE_R2_API_TOKEN: "token",
	};
}

/** Replays completed step results, like Workflows does after a restart. */
function checkpointedStep(
	run: (name: string, fn: () => Promise<unknown>) => Promise<unknown> = (
		_name,
		fn,
	) => fn(),
) {
	const completed = new Map<string, unknown>();
	return {
		completed,
		do: async (name: string, fn: () => Promise<unknown>) => {
			if (completed.has(name)) return completed.get(name);
			const value = await run(name, fn);
			completed.set(name, value);
			return value;
		},
		sleep: vi.fn(async () => {}),
	};
}

const passthroughStep = {
	do: async (_name: string, fn: () => Promise<unknown>) => fn(),
	sleep: vi.fn(async () => {}),
};

function runWorkflow(env: unknown, step: unknown = passthroughStep) {
	const workflow = Object.assign(
		Object.create(CmsRecoveryWorkflow.prototype) as CmsRecoveryWorkflow,
		{ env },
	);
	return workflow.run({ payload: control } as never, step as never);
}

function manifest(overrides: Record<string, unknown> = {}) {
	const capturedAt = new Date().toISOString();
	return {
		version: 1,
		...identity,
		capturedAt,
		retainUntil: new Date(Date.parse(capturedAt) + 29 * day).toISOString(),
		bookmark: "bookmark-1",
		bundle: { version: 7, etag: "bundle-7" },
		media: {
			count: 0,
			bytes: 0,
			pageCount: 1,
			sourceInventorySha256: "c".repeat(64),
		},
		...overrides,
	};
}

const manifestWritten = (put: ReturnType<typeof vi.fn>) =>
	put.mock.calls.some(([key]) => String(key).endsWith("manifest.json"));

describe("CMS recovery workflow", () => {
	beforeEach(() => {
		for (const fn of Object.values(capturePause)) fn.mockReset();
		authority.getCmsSiteBySlug
			.mockReset()
			.mockResolvedValue({ id: "site-1", status: "active" });
		authority.listTenantBundles
			.mockReset()
			.mockResolvedValue([{ isActive: true, version: 7, etag: "bundle-7" }]);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					success: true,
					result: [],
					result_info: { is_truncated: false },
				}),
			),
		);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("holds the scheduled-write pause through capture, releases it before verifying, and replays safely", async () => {
		const events: string[] = [];
		let released = false;
		capturePause.claim.mockImplementation(async () => {
			events.push("pause-claimed");
			return true;
		});
		capturePause.confirm.mockImplementation(async () => {
			events.push("pause-confirmed");
			return true;
		});
		capturePause.assert.mockImplementation(async () => !released);
		capturePause.release.mockImplementation(async () => {
			// A repeated release finds the exact row already deleted.
			if (!released) events.push("pause-released");
			released = true;
			return true;
		});
		const storage = memoryStorage();
		const put = storage.put.getMockImplementation()!;
		storage.put.mockImplementation(async (key, value) => {
			if (key === controlKey) events.push(`control-${JSON.parse(value).state}`);
			return put(key, value);
		});
		const env = captureEnv(async () => {
			events.push("database-snapshot");
			return { bookmark: "bookmark", databaseDigest };
		}, storage);
		let releaseResponseLost = false;
		const step = checkpointedStep(async (name, fn) => {
			const result = await fn();
			if (name === "release-capture-cron-pause" && !releaseResponseLost) {
				releaseResponseLost = true;
				await fn();
			}
			return result;
		});

		await expect(runWorkflow(env, step)).resolves.toEqual({
			captureId: control.captureId,
			status: "verified",
		});
		await expect(runWorkflow(env, step)).resolves.toMatchObject({
			status: "verified",
		});
		expect(events).toEqual([
			"pause-claimed",
			"pause-confirmed",
			"control-running",
			"database-snapshot",
			"database-snapshot",
			"pause-released",
			"control-verified",
		]);
		expect(step.sleep).not.toHaveBeenCalled();
		expect(capturePause.abort).not.toHaveBeenCalled();
	});

	it("aborts a lost pause and retains the original error if cleanup fails", async () => {
		capturePause.claim.mockResolvedValue(true);
		capturePause.confirm.mockResolvedValue(false);
		capturePause.abort.mockRejectedValue(new Error("cleanup unavailable"));
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(runWorkflow({ PLATFORM_DB: {} })).rejects.toThrow(
			"CMS recovery scheduled-write pause unavailable",
		);
		expect(capturePause.abort).toHaveBeenCalledExactlyOnceWith({}, control);
		expect(capturePause.release).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledOnce();
		log.mockRestore();
	});

	it("cleans an exact pause after capture work exhausts its retries", async () => {
		capturePause.claim.mockResolvedValue(true);
		capturePause.confirm.mockResolvedValue(true);
		capturePause.abort.mockResolvedValue(1);
		const failure = new Error("capture storage unavailable");
		const env = {
			PLATFORM_DB: {},
			RECOVERY_STORAGE: {
				get: async () => {
					throw failure;
				},
			},
		};
		await expect(runWorkflow(env)).rejects.toBe(failure);
		expect(capturePause.abort).toHaveBeenCalledExactlyOnceWith({}, control);
	});

	it("writes a v2 manifest when the SQL digest is stable despite bookmark drift", async () => {
		const startedAt = Date.parse("2026-09-29T00:00:00.000Z");
		vi.useFakeTimers();
		vi.setSystemTime(startedAt);
		const snapshot = vi
			.fn()
			.mockResolvedValueOnce({ bookmark: "bookmark-1", databaseDigest })
			.mockResolvedValueOnce({ bookmark: "bookmark-2", databaseDigest });
		const env = captureEnv(snapshot);
		const step = {
			do: async (name: string, fn: () => Promise<unknown>) => {
				if (name === "verify-source-stability")
					vi.setSystemTime(startedAt + 2 * day);
				return fn();
			},
		};
		const assertPause = vi.fn(async () => true);
		const result = await captureCmsRecovery(
			env as never,
			step as never,
			identity,
			assertPause,
		);
		expect(result).toMatchObject({
			version: 2,
			digestAlgorithm: CMS_RECOVERY_DIGEST_ALGORITHM,
			databaseDigest,
			bookmark: "bookmark-1",
			capturedAt: new Date(startedAt).toISOString(),
			retainUntil: new Date(startedAt + 29 * day).toISOString(),
		});
		expect(env.RECOVERY_STORAGE.put.mock.calls.at(-1)?.[0]).toBe(
			`${prefix}manifest.json`,
		);
		expect(assertPause).toHaveBeenCalledOnce();
	});

	it("publishes nothing when the SQL digest changes and retries from the checkpointed snapshot", async () => {
		const snapshot = vi
			.fn()
			.mockResolvedValueOnce({ bookmark: "first", databaseDigest })
			.mockResolvedValueOnce({
				bookmark: "changed",
				databaseDigest: "b".repeat(64),
			})
			.mockResolvedValueOnce({ bookmark: "later", databaseDigest });
		const env = captureEnv(snapshot);
		const step = checkpointedStep();
		await expect(
			captureCmsRecovery(env as never, step as never, identity),
		).rejects.toThrow("database changed");
		expect(manifestWritten(env.RECOVERY_STORAGE.put)).toBe(false);
		await expect(
			captureCmsRecovery(env as never, step as never, identity),
		).resolves.toMatchObject({ version: 2, bookmark: "first", databaseDigest });
		expect(snapshot).toHaveBeenCalledTimes(3);
	});

	it("accepts v1 and v2 manifests and rejects foreign, expired-window or malformed ones", () => {
		expect(
			isCmsRecoveryControl(control, { ...identity, siteId: "other" }),
		).toBe(false);
		const v1 = manifest();
		const v2 = {
			...v1,
			version: 2,
			digestAlgorithm: CMS_RECOVERY_DIGEST_ALGORITHM,
			databaseDigest,
		};
		for (const valid of [
			v1,
			v2,
			{ ...v2, media: { ...v2.media, count: 10_000, pageCount: 1000 } },
		])
			expect(isCmsRecoveryManifest(valid, identity)).toBe(true);
		for (const invalid of [
			{ ...v1, siteId: "other-site" },
			{ ...v1, retainUntil: "invalid" },
			{ ...v2, databaseDigest: undefined },
			{ ...v2, databaseDigest: "A".repeat(64) },
			{ ...v2, databaseDigest: "a".repeat(63) },
			{ ...v2, digestAlgorithm: "cms-site-sqlite-v1" },
			{ ...v2, version: 3 },
			{ ...v2, media: { ...v2.media, count: 10_001 } },
			{ ...v2, media: { ...v2.media, pageCount: 1001 } },
		])
			expect(isCmsRecoveryManifest(invalid, identity)).toBe(false);
	});

	it("returns a verified replay without copying or resetting its terminal control", async () => {
		const stored = manifest();
		const storage = memoryStorage(
			new Map([
				[controlKey, JSON.stringify({ ...control, state: "verified" })],
				[`${prefix}manifest.json`, JSON.stringify(stored)],
			]),
		);
		await expect(
			captureCmsRecovery(
				{ RECOVERY_STORAGE: storage } as never,
				{ do: vi.fn() } as never,
				identity,
			),
		).resolves.toEqual(stored);
		expect(storage.put).not.toHaveBeenCalled();
		expect(authority.getCmsSiteBySlug).not.toHaveBeenCalled();
	});

	it("verifies page inventory and every private media byte before restore", async () => {
		const bytes = new Uint8Array([1, 2, 3]);
		const record = {
			key: "image.png",
			size: 3,
			etag: "etag-1",
			sha256: createHash("sha256").update(bytes).digest("hex"),
			contentType: "image/png",
		};
		const inventory = createHash("sha256")
			.update(JSON.stringify([record.key, record.size, record.etag]))
			.digest("hex");
		const stored = manifest({
			media: {
				count: 1,
				bytes: 3,
				pageCount: 1,
				sourceInventorySha256: inventory,
			},
		});
		let page = [record];
		const storage = {
			get: vi.fn(async (key: string) => {
				if (key === controlKey)
					return {
						json: async () => ({
							...control,
							state: "verified",
							createdAt: stored.capturedAt,
						}),
					};
				if (key === `${prefix}manifest.json`)
					return { json: async () => stored };
				if (key === `${prefix}pages/00000000.json`)
					return { json: async () => page };
				if (key === `${prefix}media/image.png`)
					return { size: 3, body: new Response(bytes).body };
				return null;
			}),
		} as unknown as R2Bucket;
		await expect(
			readVerifiedCmsRecoveryCapture(storage, identity),
		).resolves.toMatchObject({ records: [record] });
		page = [{ ...record, etag: "tampered-etag" }];
		await expect(
			readVerifiedCmsRecoveryCapture(storage, identity),
		).rejects.toThrow("media manifest mismatch");
	});

	it("invalidates the manifest before media deletion and resumes a partial purge", async () => {
		const storage = memoryStorage(
			new Map([
				[controlKey, JSON.stringify(control)],
				// Listed before the manifest, so only an explicit early delete removes it.
				[`${prefix}media/image.png`, "{}"],
				[`${prefix}manifest.json`, "{}"],
			]),
		);
		const { objects } = storage;
		let failMediaOnce = true;
		const bucket = {
			put: storage.put,
			delete: vi.fn(async (keys: string | string[]) => {
				for (const key of Array.isArray(keys) ? keys : [keys]) {
					if (key.endsWith("image.png") && failMediaOnce) {
						failMediaOnce = false;
						throw new Error("R2 interrupted");
					}
					objects.delete(key);
				}
			}),
			list: vi.fn(async () => ({
				objects: [...objects.keys()].map((key) => ({ key })),
			})),
		} as unknown as R2Bucket;
		const state = () => JSON.parse(objects.get(controlKey)!).state;

		await expect(purgeCmsRecoveryObjects(bucket, control)).rejects.toThrow(
			"R2 interrupted",
		);
		expect(state()).toBe("purging");
		expect(objects.has(`${prefix}manifest.json`)).toBe(false);
		expect(objects.has(`${prefix}media/image.png`)).toBe(true);
		await purgeCmsRecoveryObjects(bucket, { ...control, state: "purging" });
		expect(objects.has(`${prefix}media/image.png`)).toBe(false);
		expect(state()).toBe("purged");
	});
});
