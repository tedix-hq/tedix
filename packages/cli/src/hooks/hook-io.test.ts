import { expect, test } from "bun:test";
import { DispatchReadTrace } from "../dispatch-read-trace";
import { retryRead } from "../read-retry";
import { readJsonChild } from "./cli-json-read";

test("dispatch diagnostics discard foreign, oversized and secret-bearing stderr fields", () => {
	let record: Record<string, any> = {};
	const trace = new DispatchReadTrace(
		{
			callId: crypto.randomUUID(),
			operation: "work.get",
			queuedAt: Date.now(),
			cooldownUntil: 0,
		},
		(value) => {
			record = value;
		},
	);
	try {
		const row = (readId: string, gatewayRequestId: string) =>
			`tedix-dispatch-phase ${JSON.stringify({ readId, phase: "http-headers", at: Date.now(), gatewayRequestId, traceId: "secret token", body: "private-work", authorization: "secret-token" })}\n`;
		trace.stderr(Buffer.from(row(crypto.randomUUID(), "foreign-read")));
		const oversized = row(trace.id, "oversized-row").trimEnd();
		trace.stderr(Buffer.from(oversized + " ".repeat(4096)));
		trace.stderr(Buffer.from("\n"));
		const valid = row(trace.id, "gateway-fixture");
		trace.stderr(Buffer.from(valid.slice(0, 30)));
		trace.stderr(Buffer.from(valid.slice(30)));
		trace.stderr(Buffer.from(row(trace.id, "later-phase").repeat(20)));
	} finally {
		trace.settled();
		trace.continued();
	}
	expect(record.http.length).toBeLessThan(21);
	expect(record.http[0].gatewayRequestId).toBe("gateway-fixture");
	expect(JSON.stringify(record)).not.toMatch(
		/foreign-read|oversized-row|private-work|secret-token|secret token|authorization|body/,
	);
});

test("a read whose own process stalled past the deadline gives the child the lost time", async () => {
	const read = readJsonChild(
		process.execPath,
		["-e", "setTimeout(() => console.log('{\"ok\":true}'), 1_600)"],
		500,
	);
	// The dispatcher's event loop is blocked; the starved child answers after.
	const until = performance.now() + 1_500;
	while (performance.now() < until);
	expect(await read).toEqual({ ok: true });
});

test("shutdown cancels a pending CLI read without waiting for its deadline", async () => {
	const shutdown = new AbortController();
	const read = readJsonChild(
		process.execPath,
		["-e", "setInterval(() => {}, 60_000)"],
		60_000,
		undefined,
		{ signal: shutdown.signal },
	);
	shutdown.abort();
	await expect(read).rejects.toThrow(/cancel/i);
});

test("a read cut short after the budget is spent gets one more slice", async () => {
	let clock = 0;
	const options = {
		operation: "work.get",
		budgetMs: 900,
		attemptMs: 300,
		log: () => {},
		now: () => clock,
		wait: async () => {},
		random: () => 0.5,
	};
	const slices: number[] = [];
	await expect(
		retryRead(async (timeoutMs) => {
			slices.push(timeoutMs);
			clock += 1_000;
			throw new Error("Tedix CLI read deadline elapsed");
		}, options),
	).rejects.toThrow("read deadline elapsed");
	expect(slices).toHaveLength(2);
	expect(slices[1]).toBeGreaterThanOrEqual(options.attemptMs);
});
