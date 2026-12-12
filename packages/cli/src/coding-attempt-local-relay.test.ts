import { expect, it } from "bun:test";
import { openCodingAttemptLocalRelay } from "./coding-attempt-local-relay";

it("keeps the same Codex endpoint while binding its credential after admission", async () => {
	const received: Array<{ key: string | null; path: string; body: unknown }> =
		[];
	const upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			received.push({
				key: request.headers.get("authorization"),
				path: new URL(request.url).pathname,
				body: await request.json(),
			});
			return new Response("data: reply\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const relay = openCodingAttemptLocalRelay("gpt-5.4");
	const send = (apiKey = relay.local.apiKey) =>
		fetch(`${relay.local.baseUrl}/responses`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ model: "gpt-5.4" }),
		});
	try {
		expect((await send()).status).toBe(503);
		relay.bind({
			vendor: "openai",
			model: "gpt-5.4",
			apiKey: "fictional-attempt-key",
			baseUrl: new URL("/provider/v1", upstream.url).href,
		});
		expect((await send("wrong-key")).status).toBe(401);
		expect(await (await send()).text()).toBe("data: reply\n\n");
		expect(received).toEqual([
			{
				key: "Bearer fictional-attempt-key",
				path: "/provider/v1/responses",
				body: { model: "gpt-5.4" },
			},
		]);
	} finally {
		relay.close();
		await upstream.stop(true);
	}
});
