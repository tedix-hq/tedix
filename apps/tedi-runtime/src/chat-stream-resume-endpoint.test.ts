import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { chatTurnProbe, sseFrames } from "../test/tedi-do";
import { edgeFetch, tediRequest } from "../test/tedi-edge";

// The DO resumes a streamed turn from its hub buffer. The live tail after a
// mid-turn reconnect is proven in `chat-stream-hub.test.ts`.
{
	const probe = chatTurnProbe({
		async facetTurn(input) {
			input.onDelta("Hel");
			input.onDelta("lo");
			return { assistantText: "Hello" };
		},
	});
	const { frames } = await probe.run({ text: "hi", clientRequestId: "req-42" });
	const runId = "tedi-1:chat:req-42";
	const deltas = frames.filter((frame) => frame.kind === "delta");
	assert.deepEqual(
		deltas.map((frame) => frame.text),
		["Hel", "lo"],
		"the turn pump emits deltas through the hub to the primary response",
	);

	const resume = async (headers: Record<string, string> = {}) => {
		const response = await probe.agent.onRequest(
			new Request(
				`https://do.internal/__internal/chat/stream?run_id=${encodeURIComponent(runId)}`,
				{ method: "GET", headers: { "X-Service-Binding": "true", ...headers } },
			),
		);
		assert.equal(response.status, 200);
		return sseFrames(await response.text());
	};
	// First connect: no Last-Event-ID replays the whole buffer from seq 0.
	assert.deepEqual(await resume(), frames);
	// Reconnect: only frames after the client's last seen seq.
	const lastSeq = frames.length - 2;
	assert.deepEqual(
		(await resume({ "Last-Event-ID": `${runId}:${lastSeq}` })).map(
			(frame) => frame.kind,
		),
		["done"],
	);
	// Unknown run: a typed recoverable error, never a hang.
	const unknown = await probe.agent.onRequest(
		new Request("https://do.internal/__internal/chat/stream?run_id=gone", {
			method: "GET",
			headers: { "X-Service-Binding": "true" },
		}),
	);
	const [error] = sseFrames(await unknown.text());
	assert.equal(error?.kind, "error");
	assert.equal(error?.recoverable, true);
}

// A reconnecting EventSource reaches the DO's GET resume only if the Worker
// edge `/hooks/chat-stream` gate forwards GET with the query
// (run_id/last_event_id) and Last-Event-ID header preserved. The alias paths and
// the trust marker are proven in `do-internal-caller.test.ts`.
{
	const run = await edgeFetch(
		tediRequest("/hooks/chat-stream?run_id=r-1&last_event_id=r-1%3A3", {
			method: "GET",
			serviceBinding: true,
			headers: { "Last-Event-ID": "r-1:3" },
		}),
	);
	const [forward] = run.forwarded;
	assert.ok(forward);
	assert.equal(forward.method, "GET");
	const forwardUrl = new URL(forward.url);
	assert.equal(forwardUrl.searchParams.get("run_id"), "r-1");
	assert.equal(forwardUrl.searchParams.get("last_event_id"), "r-1:3");
	assert.equal(forward.headers.get("Last-Event-ID"), "r-1:3");

	const post = await edgeFetch(
		tediRequest("/hooks/chat-stream", {
			method: "POST",
			serviceBinding: true,
			body: JSON.stringify({ text: "hi" }),
		}),
	);
	assert.deepEqual(await post.forwarded[0]?.json(), { text: "hi" });

	const publicCaller = await edgeFetch(
		tediRequest("/hooks/chat-stream?run_id=r-1", { method: "GET" }),
	);
	assert.equal(publicCaller.response.status, 403);
	assert.equal(publicCaller.forwarded.length, 0);
}
