import assert from "node:assert/strict";
import { memoryStorage, workflowImageBucketProbe } from "../test/tedi-do";
import {
	describeWorkflowImages,
	persistWorkflowImages,
	type WorkflowImageBucket,
	type WorkflowImageDeletePage,
} from "./workflow-image-handoff";
import { WorkflowImageCleanup } from "./workflow-image-cleanup";
import {
	WORKFLOW_IMAGE_CLEANUP_PREFIX,
	type WorkflowImageCleanupObligation,
} from "./workflow-image-cleanup-authority";
const image = {
	kind: "base64" as const,
	data: "aGk=",
	mediaType: "image/png",
	fileName: "image.png",
};
const terminal = {
	runId: "run",
	workflowInstanceId: "workflow-run",
	intent: "terminal" as const,
};
const key = `${WORKFLOW_IMAGE_CLEANUP_PREFIX}run`;
const refs = await describeWorkflowImages("tedi", "run", [image]);

function fixture({ canceled = false } = {}) {
	const storage = memoryStorage();
	const store = workflowImageBucketProbe();
	const bucket = store.bucket as unknown as WorkflowImageBucket;
	const authority = {
		runId: "cleanup-claim",
		generation: 7,
		requestHash: "a".repeat(64),
	};
	const counts = { admitted: 0, completed: 0, retries: 0 };
	let acceptedInput: unknown;
	let active = true;
	const deps: ConstructorParameters<typeof WorkflowImageCleanup>[0] = {
		storage: storage as unknown as DurableObjectStorage,
		owner: () => ({ tediId: "tedi", orgId: "org" }),
		bucket: () => bucket,
		admitCleanup: async (input) => {
			if (canceled) throw new Error("original upload denied");
			counts.admitted++;
			acceptedInput = structuredClone(input);
			return authority;
		},
		assertCleanupOriginal: async (originalAuthority, input) => {
			assert.deepEqual(originalAuthority, authority);
			assert.deepEqual(input, acceptedInput);
		},
		assertCleanupActive: async () => {
			const guard = () => {
				if (!active) throw new Error("cleanup held");
			};
			guard();
			return guard;
		},
		completeCleanup: async () => {
			counts.completed++;
		},
		nativeStatus: async () => "complete",
		canceled: async () => canceled,
		scheduleRetry: async () => {
			counts.retries++;
		},
	};
	const fresh = () => new WorkflowImageCleanup(deps);
	const journal = fresh();
	const claim = () => journal.claim("run", "workflow-run", refs, "main");
	const upload = () =>
		persistWorkflowImages(bucket, "tedi", "run", [image], () =>
			journal.assertUploadReady("run"),
		);
	return {
		storage,
		store,
		bucket,
		deps,
		fresh,
		journal,
		counts,
		claim,
		upload,
		setActive: (value: boolean) => {
			active = value;
		},
		prepare: () =>
			journal.withRun("run", async () => {
				await claim();
				await upload();
			}),
	};
}
// An identical upload retry reuses the claim; another session or owner cannot.
{
	const f = fixture();
	await f.prepare();
	await f.claim();
	assert.equal(f.counts.admitted, 1);
	await assert.rejects(
		f.journal.claim("run", "workflow-run", refs, "other"),
		/conflict/,
	);
	f.deps.owner = () => ({ tediId: "tedi", orgId: "foreign" });
	assert.equal(await f.journal.attempt("run"), "failed");
	assert.deepEqual(f.store.deleted, []);
}
// Cancellation cannot invent a new cleanup obligation.
{
	const f = fixture({ canceled: true });
	await assert.rejects(f.prepare(), /original upload denied/);
	assert.equal(await f.storage.get(key), undefined);
	assert.equal(f.store.objects.size, 0);
}
// Revocation during list stops the first delete and retry scheduling.
{
	const f = fixture();
	await f.prepare();
	const list = f.bucket.list;
	f.bucket.list = async (...args) => {
		const page = await list(...args);
		f.setActive(false);
		return page;
	};
	assert.equal(await f.journal.terminal(terminal), "failed");
	assert.deepEqual(f.store.deleted, []);
	assert.equal(f.counts.retries, 0);
}
// A hold after the first page preserves the remaining bytes until cleanup resumes.
{
	const f = fixture();
	await f.prepare();
	const cursors: (string | undefined)[] = [];
	const list = f.bucket.list;
	const del = f.bucket.delete;
	f.bucket.list = async (options) => {
		cursors.push(options?.cursor);
		const page = await list(options);
		if (options?.cursor === "page-2") return page;
		return {
			...page,
			objects: page.objects.slice(0, 1),
			truncated: true,
			cursor: "page-2",
		};
	};
	f.bucket.delete = async (...args) => {
		await del(...args);
		f.setActive(false);
	};
	assert.equal(await f.journal.terminal(terminal), "failed");
	assert.equal(f.store.objects.size, 1);
	assert.equal(f.counts.completed, 0);
	assert.equal(f.counts.retries, 0);

	f.setActive(true);
	assert.equal(await f.fresh().attempt("run"), "cleaned");
	assert.deepEqual(cursors, [undefined, "page-2"]);
	assert.equal(f.store.objects.size, 0);
	assert.equal(f.counts.completed, 1);
}
// Claimless historical rows never acquire authority through late callbacks.
{
	const f = fixture();
	await f.storage.put("wfimages:run", {
		hasImages: true,
		workflowInstanceId: "workflow-run",
		refs,
	});
	await f.storage.put(key, {
		tediId: "tedi",
		runId: "run",
		workflowInstanceId: "workflow-run",
		refs,
		dispatchRequested: true,
	});
	assert.equal(
		await f.journal.terminal({ ...terminal, intent: "cancelled" }),
		"failed",
	);
	await assert.rejects(f.claim(), /conflict|authority/);
	assert.equal(f.counts.admitted, 0);
}
// A successful delete whose ACK cannot be persisted must never be reissued.
{
	const f = fixture();
	await f.prepare();
	const put = f.storage.put;
	f.storage.put = async (storageKey, value) => {
		const row = value as WorkflowImageCleanupObligation;
		if (storageKey === key && row.page?.stage === "acknowledged")
			throw new Error("receipt write lost");
		return put(storageKey, value);
	};
	const uploadedKeys = [...f.store.objects.keys()];
	assert.equal(await f.journal.attempt("run"), "failed");
	f.storage.put = put;
	assert.equal(await f.fresh().attempt("run"), "failed");
	assert.deepEqual(f.store.deleted, uploadedKeys);
	assert.equal(f.counts.completed, 0);
}
// Revocation during a manifest read denies the first actual upload.
{
	const f = fixture();
	await f.claim();
	const get = f.bucket.get;
	f.bucket.get = async (...args) => {
		const result = await get(...args);
		f.setActive(false);
		return result;
	};
	await assert.rejects(f.upload(), /held/);
	assert.equal(f.store.objects.size, 0);
}
// Unknown run-prefix objects are not part of immutable refs and may not be deleted.
{
	const f = fixture();
	await f.prepare();
	f.store.objects.set(
		"__runtime/workflow-images/tedi/run/unowned.json",
		"unknown",
	);
	assert.equal(await f.journal.attempt("run"), "failed");
	assert.deepEqual(f.store.deleted, []);
}
// Final known ACK recovery reuses the exact receipt shape, without another delete.
{
	const f = fixture();
	await f.prepare();
	const receipts: WorkflowImageDeletePage[] = [];
	f.deps.completeCleanup = async (_authority, _input, receipt) => {
		receipts.push(structuredClone(receipt));
		if (receipts.length === 1) throw new Error("terminal receipt write lost");
	};
	const uploadedKeys = [...f.store.objects.keys()];
	assert.equal(await f.journal.attempt("run"), "failed");
	f.setActive(false);
	assert.equal(await f.fresh().attempt("run"), "cleaned");
	assert.deepEqual(f.store.deleted, uploadedKeys);
	assert.equal(receipts.length, 2);
	assert.deepEqual(receipts[0], receipts[1]);
}

// Deletion stays blocked if the issued journal changes during the final check.
for (const mode of ["page", "missing"] as const) {
	const f = fixture();
	await f.prepare();
	const assertActive = f.deps.assertCleanupActive;
	f.deps.assertCleanupActive = async (authority, input) => {
		const guard = await assertActive(authority, input);
		const row = f.storage.kv.get<WorkflowImageCleanupObligation>(key);
		if (row?.page?.stage === "issued")
			queueMicrotask(() => {
				if (mode === "missing") f.storage.kv.delete(key);
				else f.storage.kv.put(key, { ...row, page: { ...row.page, keys: [] } });
			});
		return guard;
	};
	assert.equal(await f.journal.terminal(terminal), "failed");
	assert.deepEqual(f.store.deleted, []);
	assert.equal(f.counts.completed, 0);
}
