import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	PublicRestorePermits,
	publicRestorePermitEligible,
} from "./public-restore-permits";
import type { WithCmsQueryDb } from "./core-store";
import { withCmsRestoreResponsePermit } from "./tenant-restore-fence";
import { startRestorePermitLease } from "./restore-permit-lease";
import { CMS_RESTORE_LEASE_SECONDS } from "@tedix/db/queries/cms-restore-fences/leases";

const db = {} as never;
const withDb: WithCmsQueryDb = (run) => run(db);
const identity = { siteId: "site-one", slug: "one", restoreEpoch: 7 };
const permit = {
	...identity,
	permitId: "reservation-one",
	kind: "outer" as const,
};
const durable = (params: typeof permit) => ({ ...params, kind: "nested" });
const LEASE_MS = CMS_RESTORE_LEASE_SECONDS * 1_000;

function fixture(
	clock?: ConstructorParameters<typeof PublicRestorePermits>[1],
) {
	const queries = {
		enter: vi.fn().mockResolvedValue(true),
		leave: vi.fn().mockResolvedValue(true),
	};
	const pool = new PublicRestorePermits(queries, clock);
	const tasks: Promise<unknown>[] = [];
	const forRequest = (existingOnly = false) =>
		pool.forRequest(withDb, (task) => tasks.push(task), existingOnly);
	const expire = async () => {
		await vi.advanceTimersByTimeAsync(10_000);
		await Promise.all(tasks);
	};
	const serve = (run: () => Promise<Response>, pooledPulls = false) =>
		withCmsRestoreResponsePermit(
			db,
			identity,
			run,
			queries,
			withDb,
			forRequest(),
			pooledPulls ? forRequest : undefined,
		);
	return { queries, forRequest, tasks, expire, serve };
}

function leaseHolder(renew: () => Promise<boolean>) {
	const tasks: Promise<unknown>[] = [];
	const context = {
		waitUntil: (task: Promise<unknown>) => tasks.push(task),
		abort: vi.fn(),
	};
	return { tasks, context, lease: startRestorePermitLease(context, renew) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("restore permit lease", () => {
	it("keeps a long-running holder renewable and stops renewing when it leaves", async () => {
		const renew = vi.fn().mockResolvedValue(true);
		const { tasks, context, lease } = leaseHolder(renew);
		await vi.advanceTimersByTimeAsync(LEASE_MS * 3);
		lease.assertActive();
		expect(context.abort).not.toHaveBeenCalled();
		lease.stop();
		const renewals = renew.mock.calls.length;
		expect(renewals).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(LEASE_MS);
		await Promise.all(tasks);
		expect(renew).toHaveBeenCalledTimes(renewals);
	});

	it("aborts before D1 expiry when renewal hangs and never accepts its late response", async () => {
		const pending = Promise.withResolvers<boolean>();
		const renew = vi.fn().mockReturnValue(pending.promise);
		const { tasks, context, lease } = leaseHolder(renew);
		await vi.advanceTimersByTimeAsync(LEASE_MS / 2);
		expect(context.abort).toHaveBeenCalledOnce();
		pending.resolve(true);
		await vi.advanceTimersByTimeAsync(LEASE_MS);
		await Promise.all(tasks);
		expect(renew).toHaveBeenCalledOnce();
		expect(() => lease.assertActive()).toThrow("lease lost");
	});

	it("does not abort a finished borrower when its pending renewal later fails", async () => {
		const pending = Promise.withResolvers<boolean>();
		const renew = vi.fn().mockReturnValue(pending.promise);
		const { context, lease } = leaseHolder(renew);
		await vi.advanceTimersByTimeAsync(LEASE_MS / 6);
		expect(renew).toHaveBeenCalledOnce();
		lease.stop();
		pending.resolve(false);
		await vi.advanceTimersByTimeAsync(LEASE_MS);
		expect(context.abort).not.toHaveBeenCalled();
	});
});

describe("public restore reservations", () => {
	it("awaits cleanup of an uncertain cold INSERT without a replacement borrower", async () => {
		const { queries, forRequest, tasks } = fixture();
		queries.enter.mockRejectedValueOnce(new Error("INSERT response lost"));
		const deleted = Promise.withResolvers<boolean>();
		queries.leave.mockReturnValueOnce(deleted.promise);
		const pending = forRequest().enter(db, permit);
		const rejected = expect(pending).rejects.toThrow("INSERT response lost");
		await vi.waitFor(() => expect(queries.leave).toHaveBeenCalledOnce());
		expect(tasks).toHaveLength(0);
		deleted.resolve(true);
		await rejected;
		expect(queries.leave).toHaveBeenCalledWith(db, durable(permit));
	});

	it("only borrows confirmed admission on the cache path, until it expires", async () => {
		const { queries, forRequest, tasks } = fixture();
		const cacheRead = () => forRequest(true);
		expect(await cacheRead().enter(db, permit)).toBe(false);
		expect(queries.enter).not.toHaveBeenCalled();

		const admitted = forRequest();
		expect(await admitted.enter(db, permit)).toBe(true);
		await admitted.leave(db, permit);

		const hit = cacheRead();
		expect(await hit.enter(db, permit)).toBe(true);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await cacheRead().enter(db, permit)).toBe(false);
		expect(queries.leave).not.toHaveBeenCalled();
		await hit.leave(db, permit);
		await Promise.all(tasks);
		expect(queries.enter).toHaveBeenCalledOnce();
		expect(queries.leave).toHaveBeenCalledOnce();
	});

	it("does not share reservations across sites, slugs, epochs or permit kinds", async () => {
		const { queries, forRequest, expire } = fixture();
		for (const override of [
			{},
			{ siteId: "site-two" },
			{ slug: "two" },
			{ restoreEpoch: 8 },
			{ kind: "nested" as const },
		]) {
			const request = forRequest();
			await request.enter(db, { ...permit, ...override });
			await request.leave(db, permit);
		}
		expect(queries.enter).toHaveBeenCalledTimes(5);
		await expire();
	});

	it("serves 100 buffered pages with one INSERT, no re-check and one DELETE", async () => {
		const { queries, serve, expire } = fixture();
		for (let i = 0; i < 100; i++) {
			const result = await serve(
				async () =>
					new Response("page", {
						headers: { "Content-Type": "text/html", "Content-Length": "4" },
					}),
			);
			if (!result.admitted) throw new Error("expected admission");
			expect(await result.value.text()).toBe("page");
			// The durable row admits later borrowers; the ledger is not consulted.
			queries.enter.mockResolvedValue(false);
		}
		expect(queries.enter).toHaveBeenCalledOnce();
		expect(queries.leave).not.toHaveBeenCalled();
		await expire();
		expect(queries.leave).toHaveBeenCalledOnce();
	});

	it("reads 100 stream chunks under one reservation without per-pull D1", async () => {
		const { queries, serve, expire } = fixture();
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < 100; i++) controller.enqueue(new Uint8Array([i]));
				controller.close();
			},
		});
		const result = await serve(
			async () =>
				new Response(source, {
					headers: { "Content-Type": "text/event-stream" },
				}),
			true,
		);
		if (!result.admitted) throw new Error("expected admission");
		expect((await result.value.arrayBuffer()).byteLength).toBe(100);
		expect(queries.enter).toHaveBeenCalledOnce();
		await expire();
		expect(queries.leave).toHaveBeenCalledOnce();
	});

	it("rejects a delayed stream pull after the shared reservation's admission closes", async () => {
		const { queries, serve, expire } = fixture();
		const pull = vi.fn();
		const cancel = vi.fn();
		const result = await serve(
			async () =>
				new Response(
					new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
				),
			true,
		);
		if (!result.admitted) throw new Error("expected admission");
		queries.enter.mockResolvedValue(false);
		await expire();
		await expect(result.value.body!.getReader().read()).rejects.toThrow(
			"fence unavailable",
		);
		expect(pull).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("retains an active stream borrower through expiry and waits for cancellation", async () => {
		const { queries, serve, tasks } = fixture();
		const pull = vi.fn();
		const cancel = vi.fn();
		const result = await serve(
			async () =>
				new Response(
					new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
				),
			true,
		);
		if (!result.admitted) throw new Error("expected admission");
		const reader = result.value.body!.getReader();
		const pending = reader.read();
		await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce());
		await vi.advanceTimersByTimeAsync(10_000);
		expect(queries.leave).not.toHaveBeenCalled();
		await reader.cancel("stop");
		await pending;
		await Promise.all(tasks);
		expect(cancel).toHaveBeenCalledWith("stop");
		expect(queries.leave).toHaveBeenCalledOnce();
	});

	it("runs authentication and creates the response separately for each borrower", async () => {
		const { queries, serve, expire } = fixture();
		const authenticate = vi
			.fn()
			.mockReturnValueOnce(true)
			.mockReturnValueOnce(false);
		for (const expected of [
			{ status: 200, body: "private page" },
			{ status: 401, body: "Unauthorized" },
		]) {
			const result = await serve(async () => {
				const allowed = authenticate();
				return new Response(allowed ? "private page" : "Unauthorized", {
					status: allowed ? 200 : 401,
					headers: { "Content-Type": "text/html" },
				});
			}, true);
			if (!result.admitted) throw new Error("expected site admission");
			expect(result.value.status).toBe(expected.status);
			expect(await result.value.text()).toBe(expected.body);
		}
		expect(queries.enter).toHaveBeenCalledOnce();
		await expire();
	});

	it("keeps concurrent cold admissions independent", async () => {
		const { queries, forRequest, expire } = fixture();
		const admission = Promise.withResolvers<boolean>();
		queries.enter.mockReturnValueOnce(admission.promise);
		const first = forRequest();
		const pending = first.enter(db, permit);
		const second = forRequest();
		expect(await second.enter(db, { ...permit, permitId: "second" })).toBe(
			true,
		);
		expect(queries.enter).toHaveBeenCalledTimes(2);
		admission.resolve(true);
		expect(await pending).toBe(true);
		await first.leave(db, permit);
		await second.leave(db, permit);
		await expire();
		expect(queries.leave).toHaveBeenCalledTimes(2);
	});

	it("uses a concurrently confirmed reservation after a failed admission", async () => {
		const { queries, forRequest, tasks } = fixture();
		const admission = Promise.withResolvers<boolean>();
		queries.enter.mockReturnValueOnce(admission.promise);
		const first = forRequest();
		const second = forRequest();
		const pending = first.enter(db, permit);
		const secondPermit = { ...permit, permitId: "confirmed" };
		expect(await second.enter(db, secondPermit)).toBe(true);
		admission.reject(new Error("D1 unavailable"));
		expect(await pending).toBe(true);
		await second.leave(db, secondPermit);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(queries.leave).toHaveBeenCalledExactlyOnceWith(db, durable(permit));
		await first.leave(db, permit);
		await Promise.all(tasks);
		expect(queries.leave).toHaveBeenLastCalledWith(db, durable(secondPermit));
	});

	it("reports an idle cleanup failure and removes the reservation from reuse", async () => {
		const { queries, forRequest, tasks, expire } = fixture();
		const request = forRequest();
		await request.enter(db, permit);
		await request.leave(db, permit);
		queries.leave.mockResolvedValue(false);
		const cleanup = expect(tasks[0]).rejects.toThrow(
			"reservation release failed",
		);
		await expire().catch(() => {});
		await cleanup;
		await forRequest().enter(db, { ...permit, permitId: "replacement" });
		expect(queries.enter).toHaveBeenCalledTimes(2);
	});

	it("awaits an expired reservation's deletion and surfaces release failure", async () => {
		const { queries, forRequest, tasks } = fixture();
		const render = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		const deletion = Promise.withResolvers<boolean>();
		queries.leave.mockReturnValueOnce(deletion.promise);
		const pending = withCmsRestoreResponsePermit(
			db,
			identity,
			() => {
				started.resolve();
				return render.promise;
			},
			queries,
			withDb,
			forRequest(),
		);

		await started.promise;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(queries.leave).not.toHaveBeenCalled();
		queries.enter.mockResolvedValueOnce(false);
		expect(await forRequest().enter(db, permit)).toBe(false);

		render.resolve(
			new Response("page", { headers: { "Content-Type": "text/html" } }),
		);
		let settled = false;
		void pending
			.finally(() => {
				settled = true;
			})
			.catch(() => {});
		await vi.waitFor(() => expect(queries.leave).toHaveBeenCalledOnce());
		expect(settled).toBe(false);
		expect(queries.leave).toHaveBeenCalledWith(db, {
			...queries.enter.mock.calls[0]?.[1],
			kind: "nested",
		});
		const failure = expect(pending).rejects.toThrow(
			"CMS restore fence unavailable",
		);
		deletion.reject(new Error("D1 unavailable"));
		await failure;
		await Promise.all(tasks);
	});

	it("does not let expiry clear an active render or admit a new borrower", async () => {
		let now = 0;
		const { queries, forRequest, expire } = fixture({
			now: () => now,
			schedule: (task, delayMs) =>
				new Promise<void>((resolve) => setTimeout(resolve, delayMs)).then(task),
		});
		const first = forRequest();
		const second = forRequest();
		expect(await first.enter(db, permit)).toBe(true);
		expect(await second.enter(db, { ...permit, permitId: "second" })).toBe(
			true,
		);
		await first.leave(db, permit);
		now = 9_999;
		const lastBorrower = forRequest();
		await lastBorrower.enter(db, { ...permit, permitId: "last-borrower" });
		expect(queries.enter).toHaveBeenCalledOnce();
		await lastBorrower.leave(db, permit);
		now = 10_000;
		const next = forRequest();
		await next.enter(db, { ...permit, permitId: "new-reservation" });
		expect(queries.enter).toHaveBeenCalledTimes(2);
		await expire();
		expect(queries.leave).not.toHaveBeenCalled();
		await second.leave(db, permit);
		expect(queries.leave).toHaveBeenCalledWith(db, durable(permit));
		await next.leave(db, permit);
		await expire();
		expect(queries.leave).toHaveBeenCalledTimes(2);
	});

	it("shares admission only for GET and HEAD, including authenticated reads", () => {
		const eligible = (method: string, headers: HeadersInit = {}) =>
			publicRestorePermitEligible(
				new Request("https://one.example/", { method, headers }),
			);
		expect(
			["GET", "HEAD", "POST", "PUT", "DELETE"].map((m) => eligible(m)),
		).toEqual([true, true, false, false, false]);
		expect(eligible("GET", { authorization: "Bearer fictional" })).toBe(true);
	});
});
