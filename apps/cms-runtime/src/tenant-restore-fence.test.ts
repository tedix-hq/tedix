import type { WithCmsQueryDb } from "./core-store";
import { describe, expect, test, vi } from "vite-plus/test";

import {
	withCmsRestorePermit,
	withCmsRestoreResponsePermit,
} from "./tenant-restore-fence";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";

const identity = { siteId: "site-1", slug: "tenant", restoreEpoch: 7 };
const db = {} as never;
const withDb: WithCmsQueryDb = (run) => run(db);
type PermitQueries = Parameters<typeof withCmsRestorePermit>[3];

function queries() {
	return {
		enter: vi.fn<PermitQueries["enter"]>().mockResolvedValue(true),
		leave: vi.fn<PermitQueries["leave"]>().mockResolvedValue(true),
	};
}

async function admitResponse(response: Response, ledger: PermitQueries) {
	const result = await withCmsRestoreResponsePermit(
		db,
		identity,
		async () => response,
		ledger,
		withDb,
	);
	if (!result.admitted) throw new Error("expected public read admission");
	return result.value;
}

describe("CMS tenant restore permit", () => {
	test("holds the exact tenant permit through the whole invocation", async () => {
		const ledger = queries();
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		const pending = withCmsRestorePermit(
			db,
			identity,
			() => {
				started.resolve();
				return finish.promise;
			},
			ledger,
		);
		await started.promise;
		expect(ledger.leave).not.toHaveBeenCalled();
		finish.resolve("served");
		expect(await pending).toEqual({ admitted: true, value: "served" });
		const permit = ledger.enter.mock.calls[0]![1];
		expect(permit).toMatchObject({ ...identity, kind: "nested" });
		expect(ledger.leave.mock.calls).toEqual([[db, permit]]);
	});

	test.each([
		{ reason: "a stale epoch", active: { ...identity, restoreEpoch: 8 } },
		{ reason: "another site", active: { ...identity, siteId: "site-2" } },
		{ reason: "another slug", active: { ...identity, slug: "other" } },
		{ reason: "a closed fence", active: null },
	])("does not invoke the tenant with $reason", async ({ active }) => {
		const ledger = queries();
		ledger.enter.mockImplementation(
			async (_db, permit) =>
				active !== null &&
				permit.siteId === active.siteId &&
				permit.slug === active.slug &&
				permit.restoreEpoch === active.restoreEpoch,
		);
		const run = vi.fn();
		expect(await withCmsRestorePermit(db, identity, run, ledger)).toEqual({
			admitted: false,
		});
		expect(run).not.toHaveBeenCalled();
		expect(ledger.leave).not.toHaveBeenCalled();
	});

	test("fails closed and cleans up a possibly committed acquisition", async () => {
		const ledger = queries();
		ledger.enter.mockRejectedValue(new Error("D1 down"));
		const run = vi.fn();
		await expect(
			withCmsRestorePermit(db, identity, run, ledger),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		expect(run).not.toHaveBeenCalled();
		expect(ledger.leave.mock.calls).toEqual(ledger.enter.mock.calls);
	});

	test("releases the permit when tenant execution throws", async () => {
		const ledger = queries();
		const failure = new Error("loader failure");
		await expect(
			withCmsRestorePermit(db, identity, () => Promise.reject(failure), ledger),
		).rejects.toBe(failure);
		expect(ledger.leave.mock.calls).toEqual(ledger.enter.mock.calls);
	});

	test("reports a failed release as unavailable", async () => {
		const ledger = queries();
		ledger.leave.mockResolvedValue(false);
		await expect(
			withCmsRestorePermit(db, identity, async () => "served", ledger),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
	});
});

describe("CMS public response restore permit", () => {
	test("does not create a response while the fence is closed", async () => {
		const ledger = queries();
		ledger.enter.mockResolvedValue(false);
		const run = vi.fn();
		expect(
			await withCmsRestoreResponsePermit(db, identity, run, ledger, withDb),
		).toEqual({ admitted: false });
		expect(run).not.toHaveBeenCalled();
	});

	test("releases the permit for a bodyless redirect", async () => {
		const ledger = queries();
		const redirect = Response.redirect("https://example.com");
		expect(await admitResponse(redirect, ledger)).toBe(redirect);
		expect(ledger.leave).toHaveBeenCalledOnce();
	});

	test("buffers a bounded multi-chunk body under one permit", async () => {
		const ledger = queries();
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(35_000).fill(7));
				controller.enqueue(new Uint8Array(35_000).fill(8));
				controller.close();
			},
		});
		const response = await admitResponse(
			new Response(source, {
				headers: { "content-type": "image/png", "content-length": "70000" },
			}),
			ledger,
		);
		const bytes = new Uint8Array(await response.arrayBuffer());
		expect([bytes.length, bytes[0], bytes.at(-1)]).toEqual([70_000, 7, 8]);
		expect(response.headers.get("content-type")).toBe("image/png");
		expect(ledger.enter).toHaveBeenCalledOnce();
		expect(ledger.leave).toHaveBeenCalledOnce();
	});

	test.each([
		{ type: "text/html", length: String(8 * 1024 * 1024 + 1) },
		{ type: "text/html", length: null },
		{ type: "text/event-stream", length: "1" },
	])("streams $type with declared length $length", async ({ type, length }) => {
		const ledger = queries();
		const pull = vi.fn(
			(controller: ReadableStreamDefaultController<Uint8Array>) => {
				controller.enqueue(new Uint8Array([3]));
				controller.close();
			},
		);
		const source = new ReadableStream({ pull }, { highWaterMark: 0 });
		const headers = new Headers({ "content-type": type });
		if (length !== null) headers.set("content-length", length);
		const response = await admitResponse(
			new Response(source, { headers }),
			ledger,
		);
		expect(pull).not.toHaveBeenCalled();
		expect(ledger.leave).toHaveBeenCalledOnce();
		expect(await response.arrayBuffer()).toEqual(new Uint8Array([3]).buffer);
		expect(ledger.enter).toHaveBeenCalledTimes(3);
		expect(ledger.leave.mock.calls).toEqual(ledger.enter.mock.calls);
	});

	test.each([
		{ reason: "restore closes the fence", nextEpoch: null },
		{ reason: "restore rotates the epoch", nextEpoch: 8 },
	])("denies a delayed pull after $reason", async ({ nextEpoch }) => {
		const ledger = queries();
		let liveEpoch: number | null = identity.restoreEpoch;
		ledger.enter.mockImplementation(
			async (_db, permit) => permit.restoreEpoch === liveEpoch,
		);
		const pull = vi.fn(() => {
			throw new Error("source read past the fence");
		});
		const source = new ReadableStream({ pull }, { highWaterMark: 0 });
		const response = await admitResponse(new Response(source), ledger);
		liveEpoch = nextEpoch;
		await expect(response.body!.getReader().read()).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(pull).not.toHaveBeenCalled();
		expect(ledger.leave).toHaveBeenCalledOnce();
	});

	test.each([
		{ result: "a chunk", bytes: new Uint8Array([3]), done: false },
		{ result: "EOF", bytes: undefined, done: true },
	])(
		"does not expose $result until the pull permit is released",
		async ({ bytes, done }) => {
			const ledger = queries();
			const reading = Promise.withResolvers<void>();
			const unblockRead = Promise.withResolvers<void>();
			const releasing = Promise.withResolvers<void>();
			const unblockRelease = Promise.withResolvers<boolean>();
			ledger.leave.mockResolvedValueOnce(true).mockImplementationOnce(() => {
				releasing.resolve();
				return unblockRelease.promise;
			});
			const source = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						reading.resolve();
						await unblockRead.promise;
						if (bytes) controller.enqueue(bytes);
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);
			const response = await admitResponse(new Response(source), ledger);
			const reader = response.body!.getReader();
			const delivered = vi.fn();
			const pending = reader.read().then((value) => {
				delivered();
				return value;
			});
			await reading.promise;
			expect(ledger.enter.mock.calls[1]?.[1]).toMatchObject({
				...identity,
				kind: "outer",
			});
			expect(ledger.leave).toHaveBeenCalledOnce();
			unblockRead.resolve();
			await releasing.promise;
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(delivered).not.toHaveBeenCalled();
			unblockRelease.resolve(true);
			expect(await pending).toEqual({ value: bytes, done });
		},
	);

	test("errors the same read when its chunk release fails", async () => {
		const ledger = queries();
		ledger.leave.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		const cancel = vi.fn();
		const source = new ReadableStream<Uint8Array>({
			start: (controller) => controller.enqueue(new Uint8Array([3])),
			cancel,
		});
		const response = await admitResponse(new Response(source), ledger);
		await expect(response.body!.getReader().read()).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(cancel).toHaveBeenCalledOnce();
	});

	test("cancellation waits for the in-flight pull permit to release", async () => {
		const ledger = queries();
		const reading = Promise.withResolvers<void>();
		const releasing = Promise.withResolvers<void>();
		const unblockRelease = Promise.withResolvers<boolean>();
		ledger.leave.mockResolvedValueOnce(true).mockImplementationOnce(() => {
			releasing.resolve();
			return unblockRelease.promise;
		});
		const cancelSource = vi.fn();
		const source = new ReadableStream(
			{ pull: () => reading.resolve(), cancel: cancelSource },
			{ highWaterMark: 0 },
		);
		const response = await admitResponse(new Response(source), ledger);
		const reader = response.body!.getReader();
		const read = reader.read();
		await reading.promise;
		const cancelled = vi.fn();
		const cancel = reader.cancel("stop").then(cancelled);
		await releasing.promise;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(cancelled).not.toHaveBeenCalled();
		unblockRelease.resolve(true);
		await cancel;
		expect((await read).done).toBe(true);
		expect(cancelSource).toHaveBeenCalledWith("stop");
		expect(ledger.leave).toHaveBeenCalledTimes(2);
	});
});
