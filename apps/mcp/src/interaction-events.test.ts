import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { EventAccessDeniedError } from "./interaction-event-auth";
import { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";
import { InteractionEventSubscriptions } from "./interaction-event-subscriptions";
import { interactionEventTarget } from "./interaction-event-target";
const ORG = "10000000-0000-4000-8000-000000000001",
	REQUEST = "20000000-0000-4000-8000-000000000002",
	RESPONSE = "30000000-0000-4000-8000-000000000003";
const SECRET = `whsec_${btoa("x".repeat(32))}`;
const credential = {
	authorization: "Bearer synthetic-test-only",
	mcpUrl: "https://plugin.example/mcp",
	organizationId: ORG,
	requestId: REQUEST,
};
const params = {
	name: INTERACTION_REPLY_EVENT,
	arguments: { organization_id: ORG, request_id: REQUEST },
	delivery: {
		mode: "webhook",
		url: "https://callback.example/events",
		secret: SECRET,
	},
	cursor: null,
};
const publication = {
	organizationId: ORG,
	requestId: REQUEST,
	responseId: RESPONSE,
	respondedAt: "2026-10-05T10:00:00.000Z",
};
function fixture() {
	const rows = new Map<string, unknown>();
	let alarm: number | null = null;
	let transactionTail: Promise<unknown> = Promise.resolve();
	const storage = {
		get: async (key: string) => structuredClone(rows.get(key)),
		put: async (key: string, value: unknown) => {
			rows.set(key, structuredClone(value));
		},
		delete: async (key: string) => rows.delete(key),
		list: async ({ prefix, limit }: { prefix: string; limit: number }) =>
			new Map(
				[...rows]
					.filter(([key]) => key.startsWith(prefix))
					.slice(0, limit)
					.map(([k, v]) => [k, structuredClone(v)]),
			),
		deleteAlarm: async () => {
			alarm = null;
		},
		transaction: async (
			closure: (transaction: DurableObjectStorage) => Promise<unknown>,
		) => {
			const operation = transactionTail.then(async () => {
				const before = structuredClone(rows);
				try {
					return await closure(storage);
				} catch (error) {
					rows.clear();
					for (const [k, v] of before) rows.set(k, v);
					throw error;
				}
			});
			transactionTail = operation.catch(() => {});
			return operation;
		},
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => {
			alarm = at;
		},
	} as unknown as DurableObjectStorage;
	const authorize = vi.fn(async () => ({
		owner: "synthetic-user",
		expiresAt: Date.now() + 60_000,
	}));
	const send = vi.fn(
		async (
			_url: string,
			_secret: string,
			_sub: string,
			_id: string,
			payload: unknown,
			_previousSecret?: string,
		) => {
			const value = payload as Record<string, unknown>;
			return Response.json(
				value.type === "verification" ? { challenge: value.challenge } : {},
			);
		},
	);
	return {
		rows,
		storage,
		authorize,
		send,
		events: new InteractionEventSubscriptions(storage, {} as CloudflareEnv, {
			authorize,
			send,
		}),
	};
}
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
describe("exact Interaction reply webhook lifecycle", () => {
	it("rejects private callbacks, invalid secrets, mismatched filters and replay", async () => {
		for (const invalid of [
			{
				...params,
				delivery: { ...params.delivery, url: "https://127.0.0.1/events" },
			},
			{ ...params, delivery: { ...params.delivery, secret: "whsec_eA==" } },
			{ ...params, cursor: "old" },
			{ ...params, arguments: { organization_id: ORG } },
			{ ...params, arguments: { ...params.arguments, request_id: RESPONSE } },
		]) {
			const f = fixture();
			await expect(
				f.events.subscribe({ credential, params: invalid }),
			).rejects.toBeDefined();
			expect(f.send).not.toHaveBeenCalled();
			expect(f.rows.size).toBe(0);
		}
		expect(() =>
			interactionEventTarget({ ...params.arguments, extra: "widen" }),
		).toThrow();
	});
	it("answers an authorizer outage with a retryable error and a refusal with -32024", async () => {
		const f = fixture();
		vi.spyOn(console, "warn").mockImplementation(() => {});
		f.authorize.mockRejectedValueOnce(new Error("internal API timed out"));
		await expect(
			f.events.subscribe({ credential, params }),
		).rejects.toMatchObject({
			code: -32603,
			data: { retryable: true, retryAfterMs: 5000 },
		});
		f.authorize.mockRejectedValueOnce(
			new EventAccessDeniedError("Current consent revoked"),
		);
		await expect(
			f.events.subscribe({ credential, params }),
		).rejects.toMatchObject({ code: -32024 });
		expect(f.send).not.toHaveBeenCalled();
	});
	it("delivers matching saved IDs only, rechecks access, deduplicates", async () => {
		const f = fixture();
		const { id } = await f.events.subscribe({ credential, params });
		expect(id).toBe(
			`sub_${ORG}_${REQUEST}_979fb0a285dd688ef58bcd7665ed1178e9dbb1c087c901f0670ba79b57708119`,
		);
		expect(
			await f.events.publish({ ...publication, organizationId: RESPONSE }),
		).toBe(0);
		expect(await f.events.publish(publication)).toBe(1);
		expect(await f.events.publish(publication)).toBe(0);
		await f.events.alarm();
		expect(f.authorize).toHaveBeenCalledTimes(2);
		expect(f.send.mock.calls[1]?.[4]).toEqual({
			eventId: `evt_${RESPONSE}`,
			name: INTERACTION_REPLY_EVENT,
			timestamp: publication.respondedAt,
			data: {
				organization_id: ORG,
				request_id: REQUEST,
				response_id: RESPONSE,
			},
			cursor: null,
		});
		await f.events.alarm();
		expect(f.send).toHaveBeenCalledTimes(2);
		expect(
			[...f.rows.values()].find((v) => (v as { outcome?: string }).outcome),
		).toMatchObject({ outcome: "acknowledged" });
	});
});
