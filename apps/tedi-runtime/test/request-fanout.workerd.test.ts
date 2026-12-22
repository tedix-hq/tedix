import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { buildWorkflowInstanceId } from "../src/ledger-turn-identity";
import { cancelDelegatedTurn } from "../src/request-delegation";
import { dispatchFanoutBatch, manageFanoutSlots } from "../src/request-fanout";
import { runtimeParentTurns } from "../src/runtime-parent-turns";
import { runtimeWorkflowFanout } from "../src/runtime-workflow-fanout";

const namespace = (env as unknown as { PI_TEST: DurableObjectNamespace })
	.PI_TEST;
const adminAuthorized = async () => true;

it("terminates a fan-out child and removes its stored slot after the live map is lost", async () => {
	const stub = namespace.get(namespace.idFromName(crypto.randomUUID()));
	await runInDurableObject(stub, async (_agent, ctx) => {
		const dispatch = runtimeWorkflowFanout.dispatchIndependentWorkItem;
		const clientRequestId = "fanout-request";
		const parentRunId = "parent";
		const { dispatched, childRunId } = await dispatch.call(
			{
				ctx,
				state: { tediId: "test-tedi" },
				name: "test-tedi",
				identityValue: (value: string) => value,
				getMaxConcurrentWorkItems: async () => 2,
				acceptRuntimeTurn: async () => {},
				recordWorkflowDispatch: async () => {},
				dispatchAdmittedChatWorkflow: async () => {},
				liveWorkItemSlots: new Map(),
			} as unknown as ThisParameterType<typeof dispatch>,
			{
				clientRequestId,
				parentRunId,
				parentConversationId: "parent-conversation",
				userText: "Run the child",
				independent: true,
			},
		);
		expect(dispatched).toBe(true);
		const slotKey = `fanoutslot:${childRunId}`;
		expect(await ctx.storage.get(slotKey)).toBeDefined();

		const terminate = vi.fn(async () => {});
		const get = vi.fn(async () => ({ terminate }));
		const cascade = runtimeParentTurns.cascadeCancelFanout;
		const result = await cascade.call(
			{
				ctx,
				env: { CHAT_TURN_WORKFLOW: { get } },
				activeTurnAborts: new Map(),
				liveWorkItemSlots: new Map(),
			} as unknown as ThisParameterType<typeof cascade>,
			parentRunId,
		);

		expect(result.terminated).toEqual([childRunId]);
		expect(get).toHaveBeenCalledExactlyOnceWith(
			buildWorkflowInstanceId(clientRequestId),
		);
		expect(terminate).toHaveBeenCalledTimes(1);
		expect(await ctx.storage.get(slotKey)).toBeUndefined();
	});
});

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

it("cancels children past the 200th stored slot up to the termination cap", async () => {
	const stub = namespace.get(namespace.idFromName(crypto.randomUUID()));
	await runInDurableObject(stub, async (_agent, ctx) => {
		const unrelatedSlots = Array.from({ length: 199 }, (_, index) => {
			const childRunId = `a${String(index).padStart(3, "0")}`;
			return [
				`fanoutslot:${childRunId}`,
				{ id: `other:fanout:${childRunId}`, childRunId },
			];
		});
		const children = Array.from(
			{ length: 51 },
			(_, index) => `b${String(index).padStart(3, "0")}`,
		);
		await ctx.storage.put(Object.fromEntries(unrelatedSlots.slice(0, 100)));
		await ctx.storage.put(Object.fromEntries(unrelatedSlots.slice(100)));
		await ctx.storage.put(
			Object.fromEntries(
				children.map((childRunId) => [
					`fanoutslot:${childRunId}`,
					{ id: `parent:fanout:${childRunId}`, childRunId },
				]),
			),
		);

		const terminate = vi.fn(async () => {});
		const get = vi.fn(async (_id: string) => ({ terminate }));
		const cascade = runtimeParentTurns.cascadeCancelFanout;
		const result = await cascade.call(
			{
				ctx,
				env: { CHAT_TURN_WORKFLOW: { get } },
				activeTurnAborts: new Map(),
				liveWorkItemSlots: new Map(children.map((id) => [id, id])),
			} as unknown as ThisParameterType<typeof cascade>,
			"parent",
		);
		expect(result.terminated).toEqual(children.slice(0, 50));
		expect(terminate).toHaveBeenCalledTimes(50);
		expect(await ctx.storage.get("fanoutslot:b049")).toBeUndefined();
		expect(await ctx.storage.get("fanoutslot:b050")).toBeDefined();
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
