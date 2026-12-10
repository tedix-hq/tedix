import { expect, test } from "bun:test";
import { DispatchReadTrace } from "../dispatch-read-trace";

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
		const row = (readId: string) =>
			`tedix-dispatch-phase ${JSON.stringify({ readId, phase: "http-headers", at: Date.now(), gatewayRequestId: "gateway-fixture", traceId: "secret token", body: "private-work", authorization: "secret-token" })}\n`;
		trace.stderr(Buffer.from("x".repeat(4096)));
		trace.stderr(Buffer.from("secret-token\n" + row(crypto.randomUUID())));
		const valid = row(trace.id);
		trace.stderr(Buffer.from(valid.slice(0, 30)));
		trace.stderr(Buffer.from(valid.slice(30)));
		for (let i = 0; i < 20; i++) trace.stderr(Buffer.from(valid));
	} finally {
		trace.settled();
		trace.continued();
	}
	expect(record.http).toHaveLength(12);
	expect(record.http[0].gatewayRequestId).toBe("gateway-fixture");
	expect(JSON.stringify(record)).not.toMatch(
		/private-work|secret-token|secret token|authorization|body/,
	);
});
