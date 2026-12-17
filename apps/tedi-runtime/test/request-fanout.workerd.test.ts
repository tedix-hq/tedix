import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import {
	cancelDelegatedTurn,
	dispatchFanoutBatch,
	manageFanoutSlots,
} from "../src/request-fanout";

const namespace = (env as unknown as { PI_TEST: DurableObjectNamespace })
	.PI_TEST;
const adminAuthorized = async () => true;

it("finds a parent's slots after the first page and clamps negative limits", async () => {
	const stub = namespace.get(namespace.idFromName(crypto.randomUUID()));
	await runInDurableObject(stub, async (_agent, ctx) => {
		const unrelatedSlots = Array.from({ length: 100 }, (_, index) => {
			const child = `a${String(index).padStart(3, "0")}`;
			return [`fanoutslot:${child}`, { id: `other:fanout:${child}` }];
		});
		await ctx.storage.put(Object.fromEntries(unrelatedSlots));
		await ctx.storage.put({
			"fanoutslot:b1": { id: "parent:fanout:b1" },
			"fanoutslot:b2": { id: "parent:fanout:b2" },
		});

		const url = new URL(
			"https://test.invalid/__internal/fanout-slots?parent_run_id=parent",
		);
		const list = async () => {
			const response = await manageFanoutSlots(
				{ ctx },
				new Request(url),
				url,
				adminAuthorized,
			);
			expect(response.status).toBe(200);
			return response.json();
		};
		expect(await list()).toMatchObject({
			ok: true,
			slots: [{ id: "parent:fanout:b1" }, { id: "parent:fanout:b2" }],
			truncated: false,
		});
		url.searchParams.set("limit", "-1");
		expect(await list()).toMatchObject({
			ok: true,
			slots: [{ id: "parent:fanout:b1" }],
			truncated: true,
		});
	});
});

it("rejects non-object JSON before the POST handlers use the runtime host", async () => {
	for (const body of ["null", "[]", "false"]) {
		const cancelUrl = new URL("https://test.invalid/__internal/cancel");
		const cancel = await cancelDelegatedTurn(
			{} as Parameters<typeof cancelDelegatedTurn>[0],
			new Request(cancelUrl, { method: "POST", body }),
			cancelUrl,
		);
		expect(cancel.status).toBe(400);

		const batch = await dispatchFanoutBatch(
			{} as Parameters<typeof dispatchFanoutBatch>[0],
			new Request("https://test.invalid/__internal/fanout-batch", {
				method: "POST",
				body,
			}),
			{},
			adminAuthorized,
		);
		expect(batch.status).toBe(400);
	}
});
