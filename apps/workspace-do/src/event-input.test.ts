import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	boundedEventInput,
	EVENT_INPUT_CHARS,
	SqlEventLedger,
	sumUsageTotals,
} from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import { createWorkspaceEvents } from "./workspace-do-events";

function memoryStorage(db = new Database(":memory:")): WorkspaceStorage {
	return {
		exec: <T>(sql: string, ...params: unknown[]) =>
			db.query(sql).all(...(params as never[])) as T[],
		run: (sql, ...params) => {
			if (params.length) db.query(sql).run(...(params as never[]));
			else db.exec(sql);
		},
		get: () => undefined,
		put: () => {},
		delete: () => {},
	};
}

describe("boundedEventInput", () => {
	test("keeps a small payload as it is", () => {
		const input = { outputId: "o1", patch: "short" };
		expect(boundedEventInput(input)).toBe(input);
		expect(boundedEventInput(undefined)).toBeUndefined();
	});

	test("retains a reviewable email without expanding routine events", () => {
		const input = { args: { subject: "Review", body: "x".repeat(3000) } };
		expect(boundedEventInput(input)).toMatchObject({ truncated: true });
		expect(boundedEventInput(input, 32000)).toBe(input);
		expect(boundedEventInput({ body: "x".repeat(33000) }, 32000)).toMatchObject(
			{ truncated: true },
		);
	});

	test("replaces a 1.2 MB save with a small summary in each event", () => {
		const input = { outputId: "o1", content: "x".repeat(1_200_000) };
		const stored = JSON.stringify(boundedEventInput(input));
		expect(stored.length).toBeLessThan(EVENT_INPUT_CHARS);
		expect(JSON.parse(stored)).toEqual({
			truncated: true,
			chars: JSON.stringify(input).length,
			keys: ["outputId", "content"],
		});
	});
});

test("workspace change hints preserve source cursors across restore and replay", () => {
	const db = new Database(":memory:");
	const pushed: number[] = [];
	const ledger = new SqlEventLedger(memoryStorage(db), (event) =>
		pushed.push(event.seq),
	);
	const chat = ledger.append("chat", {
		type: "assistant.done",
		turnId: "turn",
		messageId: "message",
		text: "Done",
	});
	const checkpoint = [
		{ cursor: 12, kind: "access" },
		{ cursor: 25, kind: "runs" },
	] as const;
	ledger.replayChangeHints(0, [...checkpoint]);
	const backup = db.serialize();
	const suffix = [{ cursor: 29, kind: "proposals" }] as const;
	ledger.replayChangeHints(25, [...suffix]);
	expect(() =>
		ledger.replayChangeHints(25, [{ cursor: 30, kind: "runs" }]),
	).toThrow();
	expect(ledger.latestSeq()).toBe(chat.seq);
	expect(ledger.replay(0, null)).toEqual([chat]);
	expect(pushed).toEqual([chat.seq]);

	const restored = new SqlEventLedger(
		memoryStorage(new Database(backup)),
		() => {},
	);
	expect(restored.changeHints()).toEqual(checkpoint);
	restored.replayChangeHints(25, [...suffix]);
	expect(restored.changeHints()).toEqual(ledger.changeHints());
	expect(restored.changeHints(25)).toEqual(suffix);
});

test("events that wait for a push go out together, in order, and before later work", async () => {
	const log: unknown[] = [];
	let finishPush = () => {};
	const { events, afterPushes } = createWorkspaceEvents({
		ctx: { waitUntil: () => {} } as unknown as DurableObjectState,
		store: memoryStorage(),
		push: (batch) => {
			log.push(batch.map((event) => event.seq));
			return new Promise((resolve) => {
				finishPush = resolve;
			});
		},
		recordConversationActivity: () => {},
		diagnostics: () => ({}),
		scheduleAlarm: async () => {},
		markPersonChats: () => {},
		flushPersonChatsSoon: () => {},
		flushActivity: async () => {},
		followChatPart: () => {},
	});
	const write = (text: string) =>
		events.append("chat", {
			type: "assistant.delta",
			turnId: "turn",
			messageId: "turn",
			text,
		});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	write("one");
	await settle();
	for (const text of ["two", "three", "four"]) write(text);
	afterPushes(async () => void log.push("renamed"));
	write("five");
	expect(log).toEqual([[1]]);
	for (let i = 0; i < 3; i += 1) {
		finishPush();
		await settle();
	}
	expect(log).toEqual([[1], [2, 3, 4], "renamed", [5]]);
});

describe("usageByConversation", () => {
	test("sums finished replies per conversation and counts unpriced ones", () => {
		const ledger = new SqlEventLedger(memoryStorage(), () => {});
		const done = (turnId: string, usage?: Record<string, unknown>) => ({
			type: "assistant.done" as const,
			turnId,
			messageId: turnId,
			text: "ok",
			...(usage ? { usage: usage as never } : {}),
		});
		ledger.append(
			"a",
			done("t1", { inputTokens: 1000, outputTokens: 200, costUsd: 0.01 }),
		);
		ledger.append(
			"a",
			done("t2", { inputTokens: 500, outputTokens: 100, costUsd: 0.005 }),
		);
		ledger.append(
			"b",
			done("t3", {
				inputTokens: 300,
				outputTokens: 50,
				costUnavailable: "no price for this model",
			}),
		);
		// Progress receipts and imported replies without usage are not counted.
		ledger.append("b", {
			type: "turn.usage",
			turnId: "t4",
			usage: { inputTokens: 9, outputTokens: 9 },
		});
		ledger.append("c", done("t5"));

		const usage = ledger.usageByConversation();
		expect(usage.get("a")?.inputTokens).toBe(1500);
		expect(usage.get("a")?.outputTokens).toBe(300);
		expect(usage.get("a")?.costUsd).toBeCloseTo(0.015);
		expect(usage.get("a")?.unpricedReplies).toBeUndefined();
		expect(usage.get("b")).toEqual({
			inputTokens: 300,
			outputTokens: 50,
			unpricedReplies: 1,
		});
		expect(usage.has("c")).toBe(false);

		const total = sumUsageTotals(usage.values());
		expect(total?.inputTokens).toBe(1800);
		expect(total?.outputTokens).toBe(350);
		expect(total?.costUsd).toBeCloseTo(0.015);
		expect(total?.unpricedReplies).toBe(1);
		expect(sumUsageTotals([])).toBeUndefined();
	});
});
