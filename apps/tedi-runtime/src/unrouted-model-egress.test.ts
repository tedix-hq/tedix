import assert from "node:assert/strict";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
	requireUnrestrictedModelEgress,
	unrestrictedModelAi,
} from "./unrouted-model-egress";
let calls = 0;
const env = {
	API_SERVICE: {
		fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
			calls++;
			const body = (await new Request(_input, init).json()) as {
				json?: Record<string, unknown>;
				organizationId?: string;
			};
			const input = body.json ?? body;
			assert.equal(input.organizationId, "org_lark");
			return Response.json({
				json: {
					allowed: false,
					message:
						"EU_PROVIDER_ROUTE_REQUIRED: Speech has no verified EU provider route. Ask an administrator to configure it.",
				},
			});
		},
	} as unknown as Fetcher,
};
await assert.rejects(
	requireUnrestrictedModelEgress(env, "org_lark", "Speech"),
	/EU_PROVIDER_ROUTE_REQUIRED.*administrator/,
);
assert.equal(calls, 1);
await assert.rejects(
	requireUnrestrictedModelEgress({}, "org_lark", "Speech"),
	/policy service/,
);
await requireUnrestrictedModelEgress(
	{
		API_SERVICE: {
			fetch: async () => Response.json({ json: { allowed: true } }),
		} as unknown as Fetcher,
	},
	"org_elm",
	"Speech",
);

{
	let allowed = false,
		sent = 0;
	const ai = {
		logId: "fictional-log",
		async run() {
			sent++;
			return this.logId;
		},
	};
	const scoped = unrestrictedModelAi(
		{
			API_SERVICE: {
				fetch: async () =>
					Response.json({
						json: {
							allowed,
							message: "EU_PROVIDER_ROUTE_REQUIRED: Live voice is blocked",
						},
					}),
			} as unknown as Fetcher,
		},
		ai,
		() => "org_lark",
	);
	await assert.rejects(scoped.run(), /EU_PROVIDER_ROUTE_REQUIRED/);
	assert.equal(sent, 0);
	allowed = true;
	assert.equal(await scoped.run(), "fictional-log");
	assert.equal(scoped.logId, ai.logId);
	allowed = false;
	await assert.rejects(scoped.run(), /EU_PROVIDER_ROUTE_REQUIRED/);
	assert.equal(sent, 1);
}

mock.timers.enable({ apis: ["Date", "setTimeout"] });
try {
	const fetch = mock.fn(() => new Promise<Response>(() => {}));
	const run = mock.fn(async () => "model response");
	const ai = unrestrictedModelAi(
		{ API_SERVICE: { fetch } as unknown as Fetcher },
		{ run },
		() => "org-1",
	);

	const result = ai.run().catch((error: unknown) => error);
	await setImmediate();
	assert.equal(fetch.mock.callCount(), 1);

	mock.timers.tick(5_000);
	const error = await Promise.race([result, setImmediate()]);
	assert.ok(error instanceof Error, "the hung policy check must reject");
	assert.equal(
		error.message,
		"RPC runtimeEntitlements/checkModelEgress timed out after 5000ms",
	);
	assert.equal(run.mock.callCount(), 0);
} finally {
	mock.timers.reset();
}
