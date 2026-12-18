import { describe, expect, it } from "vite-plus/test";
import {
	PLACED_JOB_LOCATION,
	identityRoutingDirectoryWriter,
	jobKind,
	runQueuePlaced,
	runScheduledPlaced,
	serveRelay,
} from "./placed-relay";

const env = {} as CloudflareEnv;
const plainCtx = () =>
	({
		waitUntil: () => {},
		passThroughOnException: () => {},
	}) as unknown as ExecutionContext;

/** A context whose runner namespace serves jobs in-process, as the object would. */
function loopbackCtx(
	handlers: Parameters<typeof serveRelay>[3],
	hints: string[] = [],
) {
	return {
		...plainCtx(),
		exports: {
			PlacedJobRunner: {
				idFromName: (name: string) => ({ name }),
				get: (_id: unknown, options: { locationHint: string }) => {
					hints.push(options.locationHint);
					return {
						fetch: (url: string, init?: RequestInit) => {
							const request = new Request(url, init);
							return serveRelay(jobKind(request)!, request, env, handlers);
						},
					};
				},
			},
		},
	} as unknown as ExecutionContext;
}

describe("placed relay", () => {
	it("routes directory registrations from different requests to the same coordinator", async () => {
		const targets: string[] = [];
		const namespace = {
			idFromName: (name: string) => name,
			get: (name: string, options: { locationHint: string }) => {
				targets.push(name);
				expect(options.locationHint).toBe(PLACED_JOB_LOCATION);
				return {
					ensureIdentityRoutingCacheKeys: async (
						owners: string[],
						key: string,
						minimum: number,
						lease: number,
					) => {
						expect([owners, key, minimum, lease]).toEqual([
							["org-one"],
							"key-b",
							100,
							200,
						]);
						return 200;
					},
				};
			},
		} as unknown as Parameters<typeof identityRoutingDirectoryWriter>[0];
		for (let request = 0; request < 2; request++) {
			const register = identityRoutingDirectoryWriter(namespace, env);
			expect(await register(["org-one"], "key-b", 100, 200)).toBe(200);
		}
		expect(targets).toEqual([
			"identity-routing-directory:3",
			"identity-routing-directory:3",
		]);
	});

	it("settles each real queue message with the relayed consumer's outcome", async () => {
		const settled: string[] = [];
		const message = (id: string, body: unknown) => ({
			id,
			body,
			ack: () => settled.push(`${id}:ack`),
			retry: (options?: { delaySeconds?: number }) =>
				settled.push(
					`${id}:retry${options?.delaySeconds ? `:${options.delaySeconds}` : ""}`,
				),
		});
		await runQueuePlaced(
			{
				queue: "tedix-automation-events",
				messages: [
					message("a", { n: 1 }),
					message("b", { n: 2 }),
					message("c", 3),
					message("d", 4),
				],
			},
			env,
			loopbackCtx({
				scheduled: async () => {},
				queue: async (batch) => {
					expect(batch.messages.map((m) => m.body)).toEqual([
						{ n: 1 },
						{ n: 2 },
						3,
						4,
					]);
					batch.messages[0]!.ack();
					batch.messages[1]!.retry();
					batch.messages[2]!.retry({ delaySeconds: 60 });
					// The fourth is left unsettled: the platform acks it on return.
				},
			}),
			async () => {
				throw new Error("ran locally");
			},
		);
		expect(settled).toEqual(["a:ack", "b:retry", "c:retry:60"]);
	});

	it("finishes waitUntil work before a relayed cron returns, and fails without a local rerun", async () => {
		let background = false;
		let locally = 0;
		const hints: string[] = [];
		await runScheduledPlaced(
			{ cron: "*/2 * * * *", scheduledTime: 1 } as ScheduledController,
			env,
			loopbackCtx(
				{
					scheduled: async (controller, _env, ctx) => {
						expect(controller.cron).toBe("*/2 * * * *");
						ctx.waitUntil(
							new Promise<void>((resolve) =>
								setTimeout(() => {
									background = true;
									resolve();
								}, 5),
							),
						);
					},
					queue: async () => {},
				},
				hints,
			),
			async () => {
				locally++;
			},
		);
		expect(background).toBe(true);
		expect(hints).toEqual([PLACED_JOB_LOCATION]);
		await expect(
			runScheduledPlaced(
				{ cron: "0 * * * *", scheduledTime: 2 } as ScheduledController,
				env,
				loopbackCtx({
					scheduled: async () => {
						throw new Error("job failed");
					},
					queue: async () => {},
				}),
				async () => {
					locally++;
				},
			),
		).rejects.toThrow("Relayed scheduled failed (500): job failed");
		expect(locally).toBe(0);
	});
});
