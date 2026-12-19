import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const dependencies = vi.hoisted(() => ({
	readRecoveryAuthority: vi.fn(),
	readVerifiedCmsRecoveryCapture: vi.fn(),
	assertSourceMediaMatches: vi.fn(),
	deleteSourceMediaObject: vi.fn(),
	restoreSourceMediaObject: vi.fn(),
}));
vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
vi.mock("./cms-recovery-authority", () => ({
	readRecoveryAuthority: dependencies.readRecoveryAuthority,
}));
vi.mock("./cms-recovery-storage", () => ({
	cmsRecoveryPrefix: (siteId: string, captureId: string) =>
		`recovery/${siteId}/${captureId}/`,
	readVerifiedCmsRecoveryCapture: dependencies.readVerifiedCmsRecoveryCapture,
}));
vi.mock("./tenant-media-backup", () => ({
	assertSourceMediaMatches: dependencies.assertSourceMediaMatches,
	deleteSourceMediaObject: dependencies.deleteSourceMediaObject,
	restoreSourceMediaObject: dependencies.restoreSourceMediaObject,
}));

import { readSiteDrillCapture } from "./cms-site-drill-capture";
import { insertSiteDrillSentinel } from "./cms-site-drill-database";
import {
	CMS_SITE_DRILL_CONFIG_KEY,
	cmsSiteDrillPrefix,
	readSiteDrillIdentity,
	type CmsSiteDrillIdentity,
} from "./cms-site-drill-identity";
import {
	cmsSiteDrillReceiptKey,
	readSiteDrillReceipt,
	type CmsSiteDrillReceipt,
} from "./cms-site-drill-receipt";
import { runCmsSiteRestoreDrill } from "./cms-site-restore-drill-workflow";

const drill: CmsSiteDrillIdentity = {
	version: 1,
	siteId: "00000000-0000-4000-8000-0000000000d1",
	slug: "site-drill-fixture",
	captureId: "00000000-0000-4000-8000-0000000000ca",
	instanceId: "cms-site-restore-drill-fixture",
};
const DRILL_PREFIX = cmsSiteDrillPrefix(drill);
const DRILL_RECEIPT_KEY = cmsSiteDrillReceiptKey(drill);
const DRILL_MANIFEST_KEY = `${DRILL_PREFIX}manifest.json`;
const BASELINE_DIGEST = "c9f8".repeat(16);
const DRIFTED_DIGEST = "b".repeat(64);

const bytes = new Uint8Array([1, 2, 3]);
const mediaKey = "images/proof.png";
const mediaPath = `media/${encodeURIComponent(mediaKey)}`;
const originalMediaKey = `recovery/${drill.siteId}/${drill.captureId}/${mediaPath}`;
const privateMediaKey = DRILL_PREFIX + mediaPath;

function chunkedStream(value: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			const halfway = Math.floor(value.byteLength / 2);
			controller.enqueue(value.subarray(0, halfway));
			controller.enqueue(value.subarray(halfway));
			controller.close();
		},
	});
}

function harness({
	interruptBefore,
	loseResultAt,
	databaseDigestBefore = BASELINE_DIGEST,
	databaseDigestAfterMutation = databaseDigestBefore,
	bookmark = "captured-bookmark",
	mediaBytes = bytes,
	sourceBytes = mediaBytes,
	privateWrite,
	checkStreaming = false,
}: {
	interruptBefore?: string;
	loseResultAt?: string;
	databaseDigestBefore?: string;
	databaseDigestAfterMutation?: string;
	bookmark?: string;
	mediaBytes?: Uint8Array;
	sourceBytes?: Uint8Array;
	privateWrite?: "corrupt" | "reject";
	checkStreaming?: boolean;
} = {}) {
	const record = {
		key: mediaKey,
		size: mediaBytes.byteLength,
		etag: "old-etag",
		sha256: createHash("sha256").update(mediaBytes).digest("hex"),
		contentType: "image/png",
	};
	dependencies.readRecoveryAuthority.mockReset().mockResolvedValue({
		siteId: drill.siteId,
		bundle: { version: 7, etag: "bundle" },
	});
	dependencies.readVerifiedCmsRecoveryCapture.mockReset().mockResolvedValue({
		manifest: {
			version: 2,
			digestAlgorithm: "cms-site-sqlite-v2",
			databaseDigest: BASELINE_DIGEST,
			bookmark: "captured-bookmark",
			bundle: { version: 7, etag: "bundle" },
			capturedAt: new Date().toISOString(),
			media: { pageCount: 1 },
		},
		records: [record],
	});

	let receipt: CmsSiteDrillReceipt | null = null;
	let sentinel: "absent" | "after" = "absent";
	let liveMedia: Uint8Array | undefined = mediaBytes;
	let databaseDigest = databaseDigestBefore;
	const copied = new Map<string, string | Uint8Array>();
	const storage = {
		async get(key: string) {
			if (key === CMS_SITE_DRILL_CONFIG_KEY) return { json: async () => drill };
			if (key === DRILL_RECEIPT_KEY && receipt)
				return { json: async () => receipt };
			const saved = copied.get(key);
			if (typeof saved === "string")
				return { json: async () => JSON.parse(saved) };
			const data = key === originalMediaKey ? sourceBytes : saved;
			return data ? { size: data.byteLength, body: chunkedStream(data) } : null;
		},
		put: vi.fn(
			async (
				key: string,
				value: string | ReadableStream<Uint8Array>,
				opts?: { onlyIf?: unknown },
			) => {
				if (key === DRILL_RECEIPT_KEY) {
					if (opts?.onlyIf && receipt) return null;
					receipt = JSON.parse(value as string) as CmsSiteDrillReceipt;
				} else if (typeof value === "string") copied.set(key, value);
				else {
					if (privateWrite === "reject")
						throw new Error("private R2 put rejected");
					const stored = new Uint8Array(
						await new Response(value).arrayBuffer(),
					);
					if (privateWrite === "corrupt") stored[0] = (stored[0] ?? 0) ^ 1;
					copied.set(key, stored);
					return { size: stored.byteLength };
				}
				return { size: typeof value === "string" ? value.length : 0 };
			},
		),
	};
	const stub = {
		readSiteDrillProof: async () => ({
			bookmark,
			sentinel,
			post: {
				id: "post-1",
				slug: "native-taxonomy-archive-proof",
				status: "published",
			},
			postDigest: "a".repeat(64),
			mediaKeys: [record.key],
			databaseDigest,
			schedulerHeartbeatValue: "2026-09-29T02:01:00.000Z",
			schedulerHeartbeatRevision: "frozen-revision",
		}),
		async prepareSiteDrillMutation() {
			if (receipt?.phase === "mutated") return;
			expect(receipt?.phase).toBe("claimed");
			sentinel = "after";
			bookmark = "mutated-bookmark";
			databaseDigest = databaseDigestAfterMutation;
			receipt = { ...receipt!, phase: "mutated" };
		},
		async scheduleSiteDrillRestore() {
			expect(receipt?.phase).toBe("media-deleted");
			expect(liveMedia).toBeUndefined();
			receipt = {
				...receipt!,
				phase: "restore-scheduled",
				undoBookmark: "undo-bookmark",
			};
		},
		async restartSiteDrill() {
			if (receipt?.phase === "restore-scheduled") sentinel = "absent";
			if (receipt?.phase === "undo-scheduled") sentinel = "after";
			if (receipt?.phase === "final-scheduled") sentinel = "absent";
		},
		async scheduleSiteDrillUndo() {
			receipt = {
				...receipt!,
				phase: "undo-scheduled",
				redoBookmark: "redo-bookmark",
			};
		},
		async scheduleSiteDrillFinalRestore() {
			expect(liveMedia).toBeUndefined();
			receipt = {
				...receipt!,
				phase: "final-scheduled",
				finalUndoBookmark: "final-undo-bookmark",
			};
		},
	};
	const env = {
		RECOVERY_STORAGE: storage,
		DB_DO: {
			idFromName: (name: string) => name,
			get: (name: string) => {
				if (name !== drill.slug)
					throw new Error(`unexpected drill site: ${name}`);
				return stub;
			},
		},
		CF_ACCOUNT_ID: "account",
		CLOUDFLARE_R2_API_TOKEN: "token",
	};
	const completed = new Map<string, unknown>();
	let failed = false;
	let lost = false;
	const step = {
		do: vi.fn(async (name: string, action: () => Promise<unknown>) => {
			if (completed.has(name)) return completed.get(name);
			if (name === interruptBefore && !failed) {
				failed = true;
				throw new Error(`interrupted at ${name}`);
			}
			const result = await action();
			if (name === loseResultAt && !lost) {
				lost = true;
				throw new Error(`lost result at ${name}`);
			}
			completed.set(name, result);
			return result;
		}),
	};
	dependencies.assertSourceMediaMatches
		.mockReset()
		.mockImplementation(async ({ missingKey }: { missingKey?: string }) => {
			if (Boolean(liveMedia) === Boolean(missingKey))
				throw new Error("media parity mismatch");
		});
	dependencies.deleteSourceMediaObject
		.mockReset()
		.mockImplementation(async () => {
			liveMedia = undefined;
		});
	dependencies.restoreSourceMediaObject
		.mockReset()
		.mockImplementation(async ({ backupKey }: { backupKey: string }) => {
			const saved = copied.get(backupKey);
			if (!(saved instanceof Uint8Array))
				throw new Error("private media missing");
			liveMedia = saved;
		});
	const postBodies: Array<ReturnType<typeof vi.fn>> = [];
	const missingMediaBodies: Array<ReturnType<typeof vi.fn>> = [];
	vi.stubGlobal("fetch", async (url: string) => {
		if (url.includes("/posts/")) {
			const cancel = vi.fn();
			postBodies.push(cancel);
			return new Response(
				new ReadableStream({
					start(controller) {
						const encoder = new TextEncoder();
						controller.enqueue(encoder.encode("Native taxonomy "));
						controller.enqueue(encoder.encode("archive proof"));
						controller.enqueue(new Uint8Array(64 * 1024));
					},
					cancel,
				}),
			);
		}
		if (!liveMedia) {
			const cancel = vi.fn();
			missingMediaBodies.push(cancel);
			return new Response(new ReadableStream({ cancel }), { status: 404 });
		}
		const response = new Response(chunkedStream(liveMedia));
		if (checkStreaming)
			vi.spyOn(response, "arrayBuffer").mockRejectedValue(
				new Error("public response was buffered"),
			);
		return response;
	});
	return {
		storage,
		copied,
		postBodies,
		missingMediaBodies,
		capture: () => readSiteDrillCapture(storage as never, drill),
		run: (instanceId = drill.instanceId, payload = {}) =>
			runCmsSiteRestoreDrill(env as never, step as never, instanceId, payload),
		get receipt() {
			return receipt;
		},
		get sentinel() {
			return sentinel;
		},
		get mediaPresent() {
			return Boolean(liveMedia);
		},
	};
}

describe("fixed disposable CMS restore drill", () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each(["not json", "null"])(
		"reports a stored drill config or receipt containing %s as invalid",
		async (body) => {
			const storage = {
				get: async () => new Response(body),
			} as unknown as R2Bucket;
			await expect(readSiteDrillIdentity(storage)).rejects.toThrow(
				/^CMS site restore drill configuration invalid$/,
			);
			await expect(readSiteDrillReceipt(storage, drill)).rejects.toThrow(
				/^CMS site restore drill receipt invalid$/,
			);
		},
	);

	it("does not leave partial sentinel writes outside a transaction", () => {
		let transaction = 0;
		const writes = new Set<number>();
		const storage = {
			transactionSync(action: () => void) {
				transaction = writes.size + 1;
				action();
				transaction = 0;
			},
			sql: {
				exec() {
					writes.add(transaction);
				},
			},
		};
		insertSiteDrillSentinel(storage as unknown as DurableObjectStorage);
		expect(writes).toEqual(new Set([1]));
	});

	it("publishes a private drill snapshot last and survives source capture purge", async () => {
		const h = harness();
		const capture = await h.capture();
		expect([...h.copied.keys()].at(-1)).toBe(DRILL_MANIFEST_KEY);
		dependencies.readVerifiedCmsRecoveryCapture.mockImplementation(
			async (_storage: unknown, _identity: unknown, prefix?: string) => {
				if (prefix !== DRILL_PREFIX) throw new Error("original capture purged");
				const page = await h.storage.get(`${prefix}pages/00000000.json`);
				return { records: await page?.json?.() };
			},
		);
		await expect(h.capture()).resolves.toMatchObject({
			records: capture.records,
		});
	});

	it.each([
		["source copy digest mismatch", { sourceBytes: new Uint8Array([4, 5, 6]) }],
		["copied backup digest mismatch", { privateWrite: "corrupt" }],
		["private R2 put rejected", { privateWrite: "reject" }],
	] as const)(
		"leaves the snapshot unpublished on %s",
		async (error, options) => {
			const h = harness(options);
			await expect(h.capture()).rejects.toThrow(error);
			expect(h.copied.has(DRILL_MANIFEST_KEY)).toBe(false);
		},
	);

	it("rejects arbitrary instance ids and payloads before a mutation", async () => {
		const h = harness();
		await expect(h.run("other")).rejects.toThrow(
			"configured Workflow instance ID",
		);
		await expect(
			h.run(drill.instanceId, { siteId: drill.siteId }),
		).rejects.toThrow("empty parameters");
		expect(h.receipt).toBeNull();
		expect(h.sentinel).toBe("absent");
	});

	it("rejects SQLite drift before claiming the fixed site", async () => {
		const h = harness({ databaseDigestBefore: DRIFTED_DIGEST });
		await expect(h.run()).rejects.toThrow("database drifted from capture");
		expect(h.receipt).toBeNull();
	});

	it("rejects full SQLite drift after the sentinel mutation", async () => {
		const h = harness({ databaseDigestAfterMutation: DRIFTED_DIGEST });
		await expect(h.run()).rejects.toThrow("database proof mismatch");
		expect(h.receipt?.phase).toBe("mutated");
		expect(dependencies.deleteSourceMediaObject).not.toHaveBeenCalled();
	});

	it("verifies restore and undo with large streamed media and a different live bookmark", async () => {
		const mediaBytes = new Uint8Array(1024 * 1024 + 17).fill(42);
		const h = harness({
			mediaBytes,
			bookmark: "different-bookmark",
			checkStreaming: true,
		});
		await expect(h.run()).resolves.toEqual({
			status: "verified",
			evidence: "fresh",
		});
		expect(h.receipt?.phase).toBe("verified");
		expect(h.sentinel).toBe("absent");
		expect(h.mediaPresent).toBe(true);
		expect(
			h.storage.put.mock.calls.find(([key]) => key === privateMediaKey)?.[1],
		).toBeInstanceOf(ReadableStream);
		for (const bodies of [h.postBodies, h.missingMediaBodies]) {
			expect(bodies.length).toBeGreaterThan(0);
			for (const cancel of bodies) expect(cancel).toHaveBeenCalled();
		}
	});

	it("resumes a lost claim result without claiming twice", async () => {
		const h = harness({ loseResultAt: "preflight-and-claim-fixed-site" });
		await expect(h.run()).rejects.toThrow("lost result");
		expect(h.receipt?.phase).toBe("claimed");
		await expect(h.run()).resolves.toMatchObject({ status: "verified" });
		expect(
			h.storage.put.mock.calls.filter(
				([key, , opts]) => key === DRILL_RECEIPT_KEY && opts?.onlyIf,
			),
		).toHaveLength(1);
	});

	it.each([
		["schedule-fixed-site-restore", "mutated"],
		["schedule-final-baseline-restore", "undo-scheduled"],
	])(
		"compensates media after %s fails and can resume",
		async (interruptBefore, phase) => {
			const h = harness({ interruptBefore });
			await expect(h.run()).rejects.toThrow(
				`interrupted at ${interruptBefore}`,
			);
			expect(h.receipt?.phase).toBe(phase);
			expect(h.mediaPresent).toBe(true);
			await expect(h.run()).resolves.toMatchObject({ status: "verified" });
			expect(h.mediaPresent).toBe(true);
		},
	);
});
