import assert from "node:assert/strict";
import type { TurnImagePart } from "@tedix/voice/stt";
import { workflowImageBucketProbe } from "../test/tedi-do";
import {
	cleanupWorkflowImages,
	describeWorkflowImages,
	persistWorkflowImages,
	type WorkflowImageBucket,
	type WorkflowImageDeleteControl,
	type WorkflowImageRef,
} from "./workflow-image-handoff";

const ready = async () => () => {};
function cleanupControl(allowedKeys: string[]): WorkflowImageDeleteControl {
	return {
		cursor: null,
		allowedKeys,
		assertReady: ready,
		issued: async () => {},
		acknowledged: async () => {},
	};
}

function imageStore() {
	const { bucket: probe, objects, deleted } = workflowImageBucketProbe();
	const bucket = probe as unknown as WorkflowImageBucket;
	return {
		bucket,
		probe,
		objects,
		deleted,
		persist: (tediId: string, runId: string, images: TurnImagePart[]) =>
			persistWorkflowImages(bucket, tediId, runId, images, ready),
		read: (refs: WorkflowImageRef[]) =>
			refs.map(({ key }) => JSON.parse(objects.get(key)!)),
	};
}
const inline: TurnImagePart = {
	kind: "base64",
	data: "aGVsbG8=",
	mediaType: "image/png",
	fileName: "image.png",
};
const hosted: TurnImagePart = {
	...inline,
	kind: "url",
	data: "https://example.com/image.png",
};
const dataUrl: TurnImagePart = {
	...inline,
	kind: "url",
	data: `data:image/png;base64,${inline.data}`,
};

// The cleanup obligation describes the same private objects written by upload.
{
	const store = imageStore();
	const images = [dataUrl, hosted];
	const refs = await describeWorkflowImages("tedi/one", "run/one", images);
	assert.deepEqual(await store.persist("tedi/one", "run/one", images), refs);
	await assert.rejects(
		store.persist("tedi/one", "run/one", [hosted, dataUrl]),
		/workflow_image_conflict/,
	);
	assert.deepEqual(store.read(refs), [inline, hosted]);
}

// Competing uploads may leave only the winning payload and its manifest.
{
	const store = imageStore();
	const results = await Promise.allSettled([
		store.persist("tedi", "race", [inline]),
		store.persist("tedi", "race", [hosted]),
	]);
	const winners = results.filter((result) => result.status === "fulfilled");
	const losers = results.filter((result) => result.status === "rejected");
	assert.equal(winners.length, 1);
	assert.match(String(losers[0]?.reason), /workflow_image_conflict/);
	assert.equal(store.objects.size, 2);
}

// An identical retry can finish writing a payload after the manifest was claimed.
{
	const store = imageStore();
	const put = store.probe.put;
	store.probe.put = async (key, body, options) => {
		if (!key.endsWith("manifest.json")) throw new Error("simulated_reset");
		return put(key, body, options);
	};
	await assert.rejects(
		store.persist("tedi", "reset", [inline]),
		/simulated_reset/,
	);
	store.probe.put = put;
	await assert.rejects(
		store.persist("tedi", "reset", [hosted]),
		/workflow_image_conflict/,
	);
	assert.deepEqual(store.read(await store.persist("tedi", "reset", [inline])), [
		inline,
	]);
}

const maxBytes = 5 * 1024 * 1024;
const large = Buffer.alloc(maxBytes).toString("base64");
const four = Array.from({ length: 4 }, (_, index) => ({
	...inline,
	data: large,
	fileName: `${index}.png`,
}));
{
	const store = imageStore();
	const compact = await store.persist("tedi", "large", four);
	assert.ok(
		JSON.stringify(compact).length < 2048,
		"four maximum-size images remain a compact Workflow payload",
	);
	assert.deepEqual(store.read(compact), four);

	const escaped = { ...four[0]!, fileName: "\u0000".repeat(512) };
	assert.deepEqual(
		store.read(await store.persist("tedi", "escaped", [escaped])),
		[escaped],
	);
}
{
	const store = imageStore();
	const oversized = Buffer.alloc(maxBytes + 1).toString("base64");
	const invalidImages: TurnImagePart[] = [
		{ ...inline, data: oversized },
		{ ...dataUrl, data: `data:image/png;base64,${oversized}` },
		{ ...hosted, data: "file:///image.png" },
		{ ...dataUrl, mediaType: "image/jpeg" },
		{ ...inline, data: "broken!=" },
		{ ...inline, mediaType: "application/pdf" },
		{ ...inline, fileName: "a".repeat(513) },
	];
	for (const images of [
		Array.from({ length: 5 }, () => inline),
		...invalidImages.map((image) => [inline, image]),
	]) {
		await assert.rejects(
			store.persist("tedi", "invalid", images),
			/workflow_image_invalid/,
		);
	}
	assert.equal(store.objects.size, 0, "invalid batches leave no objects");
}

// Drain all pages, including the manifest, without touching another run's objects.
{
	const store = imageStore();
	await store.persist("other", "cleanup", [inline]);
	await store.persist("tedi/one", "other", [inline]);
	const retained = new Map(store.objects);
	await store.persist("tedi/one", "cleanup", [inline, hosted]);
	const owned = [...store.objects.keys()].filter((key) => !retained.has(key));
	const list = store.bucket.list;
	store.bucket.list = async (options) => {
		const page = await list(options);
		const after = options?.cursor ?? "";
		const remaining = page.objects
			.filter(({ key }) => key > after)
			.sort((a, b) => a.key.localeCompare(b.key));
		if (remaining.length <= 1) return { ...page, objects: remaining };
		const first = remaining[0]!;
		return { ...page, objects: [first], truncated: true, cursor: first.key };
	};
	await cleanupWorkflowImages(
		store.bucket,
		"tedi/one",
		"cleanup",
		cleanupControl(owned),
	);
	assert.deepEqual(store.objects, retained);
}

// A hold after the async authority check must stop the first upload write.
{
	const store = imageStore();
	let held = false;
	await assert.rejects(
		persistWorkflowImages(
			store.bucket,
			"tedi",
			"await-gap",
			[inline],
			async () => {
				queueMicrotask(() => {
					held = true;
				});
				return () => {
					if (held) throw new Error("wire held");
				};
			},
		),
		/wire held/,
	);
	assert.equal(store.objects.size, 0);
}

// A hold after delete intent is recorded must preserve the payload.
{
	const store = imageStore();
	await store.persist("tedi", "delete-gap", [inline]);
	let held = false;
	await assert.rejects(
		cleanupWorkflowImages(store.bucket, "tedi", "delete-gap", {
			...cleanupControl([...store.objects.keys()]),
			assertReady: async () => () => {
				if (held) throw new Error("delete wire held");
			},
			issued: async () => {
				held = true;
			},
			acknowledged: async () => {
				assert.fail("a blocked delete must not be acknowledged");
			},
		}),
		/delete wire held/,
	);
	assert.deepEqual(store.deleted, []);
}

// A queued microtask mutating a caller-owned image during asynchronous
// hashing cannot change the snapshotted payload; stored bytes match the refs.
{
	const store = imageStore();
	const mutable: TurnImagePart = { ...inline, fileName: "before.png" };
	const persisted = store.persist("tedi", "mutate", [mutable]);
	queueMicrotask(() => {
		mutable.fileName = "after.png";
	});
	const mutatedRefs = await persisted;
	assert.equal(mutatedRefs[0]!.fileName, "before.png");
	assert.deepEqual(store.read(mutatedRefs), [
		{ ...inline, fileName: "before.png" },
	]);
}

// A cursor cycle must stop before deleting a previously issued key again.
{
	const store = imageStore();
	const refs = await store.persist("tedi", "cyclic-cursor", [inline, hosted]);
	const keys = refs.map(({ key }) => key);
	const pages = [0, 1, 0].map((index) => ({
		objects: [{ key: keys[index]! }] as R2Object[],
		delimitedPrefixes: [],
		truncated: true as const,
		cursor: String(index + 1),
	}));
	store.bucket.list = async () => {
		const page = pages.shift();
		assert.ok(page, "cleanup must stop when a page is replayed");
		return page;
	};
	await assert.rejects(
		cleanupWorkflowImages(
			store.bucket,
			"tedi",
			"cyclic-cursor",
			cleanupControl(keys),
		),
		/workflow_image_invalid/,
	);
	assert.deepEqual(store.deleted, keys);
}
