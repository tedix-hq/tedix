import { expect, it } from "bun:test";
import { AgentRuntime } from "./agent-runtime";
import { createTediAgentAdapter } from "./tedi-agent-adapter";

it("allows a retry without duplicate delivery when saving the send intent fails", async () => {
	let sends = 0;
	const adapter = createTediAgentAdapter({
		sessionKey: "test",
		deadline: new AbortController().signal,
		readTurn: async () => null,
		async call(method, input) {
			if (method === "messages_read") return { messages: [] };
			sends++;
			const { client_request_id } = input as { client_request_id: string };
			return { accepted: true, run_id: `test:mcp:${client_request_id}` };
		},
		wait: async (_, signal) => {
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		},
	});
	const runtime = new AgentRuntime(adapter);
	const session = await runtime.openSession({ cwd: "/test", settings: {} });
	const turn = { marker: "retry", text: "brief" };
	try {
		const failure = new Error("Disk full");
		await expect(
			runtime.startTurn(session, turn, async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(sends).toBe(0);

		await runtime.startTurn(session, turn, async () => {});
		expect(sends).toBe(1);
	} finally {
		await session.close();
	}
});
