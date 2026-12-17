import { expect, it } from "bun:test";
import { createTediAgentAdapter } from "./tedi-agent-adapter";

it("starts another turn in the same session after the provider rejects", async () => {
	const rejection = new Error("Provider unavailable");
	const starts: object[] = [];
	const adapter = createTediAgentAdapter({
		sessionKey: "test-session",
		async call(method, input) {
			if (method === "messages_read") return { messages: [] };
			starts.push(input);
			if (starts.length === 1) throw rejection;
			expect(input).toHaveProperty("client_request_id");
			const { client_request_id } = input as { client_request_id: string };
			return { accepted: true, run_id: `test-run:mcp:${client_request_id}` };
		},
		wait: (_ms, signal) =>
			new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			}),
	});
	const session = await adapter.openSession({
		cwd: process.cwd(),
		settings: {},
	});

	try {
		await expect(
			session.startTurn({ text: "First turn", marker: "first" }),
		).rejects.toBe(rejection);
		await session.startTurn({ text: "Second turn", marker: "second" });
		expect(starts).toHaveLength(2);
		expect(starts[1]).toMatchObject({
			session_key: "test-session",
			text: "Second turn",
		});
	} finally {
		await session.close();
	}
});
