import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { apiKeys, apiKeyUsageReceipts } from "@tedix/db/schema/api-keys";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { enqueueApiKeyUsage } from "../services/request-write-queue";
import type { AutomationQueueMessage } from "./automation-events";
import {
	buildAutomationSkillWorkflowInput,
	consumeAutomationEvents,
	handleAutomationEventMessage,
	normalizeReceivedQueueKind,
} from "./automation-events";

const ORG = "0f0f0f0f-0000-4000-8000-000000000001";
const TEDI = "5eed0024-0000-4000-8000-000000000024";

const env = {} as CloudflareEnv;

describe("handleAutomationEventMessage", () => {
	it("preserves the reviewed revision separately from untrusted workflow parameters", () => {
		const input = buildAutomationSkillWorkflowInput({
			kind: "skill_workflow",
			organizationId: ORG,
			tediId: TEDI,
			skillId: "skill",
			expectedSkillRevision: 7,
			params: { expectedSkillRevision: 99 },
			idempotencyKey: "revision:7",
		});
		expect(input.expectedSkillRevision).toBe(7);
		expect(input.params.expectedSkillRevision).toBe(99);
	});
	it("maps queue idempotency to both admission and tenant deliverable context", () => {
		expect(
			buildAutomationSkillWorkflowInput({
				kind: "skill_workflow",
				organizationId: ORG,
				tediId: TEDI,
				slug: "kitchen-sink",
				params: {
					week: "2026-07-06",
					automationIdempotencyKey: "caller-must-not-override",
				},
				idempotencyKey: "ks:2026-07-06",
			}),
		).toEqual({
			skillId: undefined,
			slug: "kitchen-sink",
			tediId: TEDI,
			idempotencyKey: "ks:2026-07-06",
			params: {
				week: "2026-07-06",
				automationIdempotencyKey: "ks:2026-07-06",
			},
		});
	});

	it("acks poison messages without dispatching (never retry-loops)", async () => {
		let dispatched = false;
		const outcome = await handleAutomationEventMessage(
			env,
			{ kind: "nope", garbage: true },
			{},
			{
				runSkillWorkflow: async () => {
					dispatched = true;
					return { status: "queued" };
				},
				enqueueTediTurn: async () => {
					dispatched = true;
					return { status: "queued" };
				},
			},
		);
		expect(outcome).toBe("ack");
		expect(dispatched).toBe(false);
	});

	it("dispatches skill_workflow events and acks", async () => {
		let seen: unknown;
		const outcome = await handleAutomationEventMessage(
			env,
			{
				kind: "skill_workflow",
				organizationId: ORG,
				tediId: TEDI,
				slug: "kitchen-sink",
				params: { week: "2026-07-06" },
				idempotencyKey: "ks:2026-07-06",
			},
			{},
			{
				runSkillWorkflow: async (e) => {
					seen = e;
					return { status: "queued" };
				},
			},
		);
		expect(outcome).toBe("ack");
		expect((seen as { slug: string }).slug).toBe("kitchen-sink");
	});

	it("dispatches tedi_turn events, retries on failed status", async () => {
		const outcome = await handleAutomationEventMessage(
			env,
			{
				kind: "tedi_turn",
				organizationId: ORG,
				tediId: TEDI,
				content: "run the weekly report",
				idempotencyKey: "turn:1",
			},
			{},
			{ enqueueTediTurn: async () => ({ status: "failed" }) },
		);
		expect(outcome).toBe("retry");
	});

	it("retries when dispatch throws (transient)", async () => {
		const outcome = await handleAutomationEventMessage(
			env,
			{
				kind: "skill_workflow",
				organizationId: ORG,
				tediId: TEDI,
				skillId: "5eed0021-0000-4000-8000-000000000021",
				idempotencyKey: "ks:throw",
			},
			{},
			{
				runSkillWorkflow: async () => {
					throw new Error("upstream 503");
				},
			},
		);
		expect(outcome).toBe("retry");
	});
});

describe("consumeAutomationEvents", () => {
	it("updates API-key usage only after queue delivery and only once per event", async () => {
		using sqlite = new DatabaseSync(":memory:");
		sqlite.exec(schemaDdl(organizations, apiKeys));
		sqlite.exec(`PRAGMA foreign_keys = OFF;
			INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview)
			VALUES ('key', '${ORG}', 'example', 'hash', 'preview');`);
		const key = { id: "key", organizationId: ORG };
		const send = vi
			.fn<(body: unknown) => Promise<void>>()
			.mockResolvedValue(undefined);
		const env = {
			DB: createD1Facade(sqlite),
			AUTOMATION_EVENTS: { send },
		} as unknown as CloudflareEnv;
		await enqueueApiKeyUsage(env, key, { userAgent: "example client" });
		await enqueueApiKeyUsage(env, key);
		const counts = () =>
			sqlite.prepare("SELECT total_requests FROM api_keys").get();
		expect(counts()).toEqual({ total_requests: 0 });
		const deliveries = send.mock.calls.map(([body]) => ({
			body,
			ack: vi.fn(),
			retry: vi.fn(),
		}));
		await consumeAutomationEvents(env, deliveries);
		expect(counts()).toEqual({ total_requests: 0 });
		expect(deliveries.map(({ retry }) => retry.mock.calls.length)).toEqual([
			1, 1,
		]);
		sqlite.exec(schemaDdl(apiKeyUsageReceipts));
		await consumeAutomationEvents(env, deliveries);
		await consumeAutomationEvents(env, deliveries);
		expect(counts()).toEqual({ total_requests: 2 });
		expect(deliveries.map(({ ack }) => ack.mock.calls.length)).toEqual([2, 2]);
	});

	it("settles each message independently", async () => {
		const settled: string[] = [];
		const msg = (body: unknown, tag: string): AutomationQueueMessage => ({
			body,
			ack: () => settled.push(`ack:${tag}`),
			retry: () => settled.push(`retry:${tag}`),
		});
		await consumeAutomationEvents(
			env,
			[
				msg({ kind: "bogus" }, "poison"),
				msg(
					{
						kind: "tedi_turn",
						organizationId: ORG,
						tediId: TEDI,
						content: "hello",
						idempotencyKey: "a",
					},
					"good",
				),
				msg(
					{
						kind: "tedi_turn",
						organizationId: ORG,
						tediId: TEDI,
						content: "hello",
						idempotencyKey: "b",
					},
					"bad",
				),
			],
			{},
			{
				enqueueTediTurn: async (e) => ({
					status: e.idempotencyKey === "b" ? "failed" : "queued",
				}),
			},
		);
		expect(settled.sort()).toEqual(["ack:good", "ack:poison", "retry:bad"]);
	});

	it("dispatches a batch concurrently, not one message after another", async () => {
		const turn = (key: string): AutomationQueueMessage => ({
			body: {
				kind: "tedi_turn",
				organizationId: ORG,
				tediId: TEDI,
				content: "draft",
				idempotencyKey: key,
			},
			ack: () => {},
			retry: () => {},
		});
		const started: string[] = [];
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const consumed = consumeAutomationEvents(
			env,
			[turn("a"), turn("b")],
			{},
			{
				enqueueTediTurn: async (e) => {
					started.push(e.idempotencyKey);
					await held;
					return { status: "queued" };
				},
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(started).toEqual(["a", "b"]);
		release();
		await consumed;
	});

	it("skips a fallback drafting turn once the question has a draft", async () => {
		const dispatched: string[] = [];
		const event = (key: string, interactionId: string) => ({
			kind: "tedi_turn",
			organizationId: ORG,
			tediId: TEDI,
			content: "draft",
			idempotencyKey: key,
			skipIfReplyDraftFor: interactionId,
		});
		const deps = {
			hasReplyDraft: async (_org: string, id: string) => id === "drafted",
			enqueueTediTurn: async (e: { idempotencyKey: string }) => {
				dispatched.push(e.idempotencyKey);
				return { status: "queued" };
			},
		};
		await expect(
			handleAutomationEventMessage(env, event("a", "drafted"), {}, deps),
		).resolves.toBe("ack");
		await expect(
			handleAutomationEventMessage(env, event("b", "missed"), {}, deps),
		).resolves.toBe("ack");
		expect(dispatched).toEqual(["b"]);
	});

	it("separates mixed-version unsupported kinds from malformed poison with bounded receivedKind", async () => {
		expect(normalizeReceivedQueueKind({ kind: "mcp_telemetry_batch" })).toBe(
			"mcp_telemetry_batch",
		);
		expect(normalizeReceivedQueueKind({ kind: "future_kind_v2" })).toBe(
			"unknown",
		);
		expect(normalizeReceivedQueueKind({ kind: "secret payload!" })).toBe(
			"unknown",
		);
		expect(normalizeReceivedQueueKind({ kind: 42 })).toBe("unknown");
		expect(normalizeReceivedQueueKind({})).toBe("missing");
		expect(normalizeReceivedQueueKind(null)).toBe("missing");

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const consumerEnv = {
				GIT_SHA: "oldrev01",
				CF_VERSION_METADATA: { id: "ver-old" },
			} as unknown as CloudflareEnv;

			const settled: string[] = [];
			await consumeAutomationEvents(consumerEnv, [
				{
					id: "msg-mixed-1",
					attempts: 1,
					body: {
						kind: "future_telemetry_v2",
						organizationId: ORG,
						secret: "must-not-log",
					},
					ack: () => settled.push("ack:mixed"),
					retry: () => settled.push("retry:mixed"),
				},
				{
					id: "msg-malformed-1",
					attempts: 2,
					body: { kind: "has spaces secret-token" },
					ack: () => settled.push("ack:malformed"),
					retry: () => settled.push("retry:malformed"),
				},
				{
					id: "msg-missing-1",
					attempts: 1,
					body: null,
					ack: () => settled.push("ack:missing"),
					retry: () => settled.push("retry:missing"),
				},
				{
					id: "msg-schema-1",
					attempts: 1,
					body: {
						kind: "mcp_telemetry_batch",
						organizationId: "not-a-uuid",
						events: [],
					},
					ack: () => settled.push("ack:schema"),
					retry: () => settled.push("retry:schema"),
				},
			]);

			expect(settled.sort()).toEqual([
				"ack:malformed",
				"ack:missing",
				"ack:mixed",
				"ack:schema",
			]);

			const warnings = warnSpy.mock.calls.map(
				(call) => JSON.parse(String(call[0])) as Record<string, unknown>,
			);
			const rawAll = warnSpy.mock.calls
				.map((call) => String(call[0]))
				.join("\n");
			expect(rawAll).not.toContain("future_telemetry_v2");
			expect(rawAll).not.toContain("must-not-log");
			expect(rawAll).not.toContain("secret-token");

			expect(warnings.find((w) => w.messageId === "msg-mixed-1")).toMatchObject(
				{
					event: "automation_events.unsupported_kind",
					reason: "unsupported_kind",
					receivedKind: "unknown",
					messageId: "msg-mixed-1",
					deliveryAttempt: 1,
					consumerRevision: "oldrev01@ver-old",
				},
			);
			expect(
				warnings.find((w) => w.messageId === "msg-malformed-1"),
			).toMatchObject({
				event: "automation_events.poison_acked",
				reason: "malformed_poison",
				receivedKind: "unknown",
				messageId: "msg-malformed-1",
				deliveryAttempt: 2,
				consumerRevision: "oldrev01@ver-old",
			});
			expect(
				warnings.find((w) => w.messageId === "msg-missing-1"),
			).toMatchObject({
				event: "automation_events.poison_acked",
				reason: "malformed_poison",
				receivedKind: "missing",
				messageId: "msg-missing-1",
				deliveryAttempt: 1,
				consumerRevision: "oldrev01@ver-old",
			});
			expect(
				warnings.find((w) => w.messageId === "msg-schema-1"),
			).toMatchObject({
				event: "automation_events.poison_acked",
				reason: "schema_mismatch",
				receivedKind: "mcp_telemetry_batch",
				messageId: "msg-schema-1",
				deliveryAttempt: 1,
				consumerRevision: "oldrev01@ver-old",
			});
		} finally {
			warnSpy.mockRestore();
		}
	});
});
