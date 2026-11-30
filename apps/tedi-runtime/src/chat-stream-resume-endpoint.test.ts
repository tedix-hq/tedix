import assert from "node:assert/strict";
import { chatTurnProbe, sseFrames } from "../test/tedi-do";
import { edgeFetch, tediRequest } from "../test/tedi-edge";
import { ChatStreamHub, type FrameSink } from "./chat-stream-hub";

const RUN = "tedi-7:chat:req-42";

function recordingSink(): FrameSink & {
	kinds: () => string[];
	closed: boolean;
} {
	const chunks: string[] = [];
	const sink = {
		closed: false,
		write(c: string) {
			chunks.push(c);
		},
		close() {
			sink.closed = true;
		},
		kinds() {
			return chunks
				.map((c) => c.match(/data: (.*)\n\n$/)?.[1] ?? "")
				.filter((s) => s.length > 0)
				.map((j) => (JSON.parse(j) as { kind: string }).kind);
		},
	};
	return sink;
}

// A first connection to a live run replays the whole buffer, then tails it.
{
	const hub = new ChatStreamHub();
	hub.openRun(RUN, recordingSink()); // primary (the POST turn's own sink)
	hub.emit(RUN, { kind: "delta", text: "a" });
	hub.emit(RUN, { kind: "delta", text: "b" });

	// A fresh EventSource GET arrives mid-turn with NO Last-Event-ID.
	const resume = recordingSink();
	const res = hub.attach(RUN, resume, { runId: RUN, seq: -1 });
	assert.equal(res.outcome, "attached-live");
	// It must have received BOTH already-buffered deltas (from seq 0), not zero.
	assert.deepEqual(resume.kinds(), ["delta", "delta"]);

	// ...then the live continuation reaches it too.
	hub.emit(RUN, { kind: "delta", text: "c" });
	hub.emit(RUN, { kind: "done", text: "abc" });
	assert.deepEqual(resume.kinds(), ["delta", "delta", "delta", "done"]);
}

// The DO resumes a streamed turn from its hub buffer.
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
	assert.equal(frames.at(-1)?.kind, "done");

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
	assert.deepEqual(
		(await resume()).map((frame) => frame.kind),
		frames.map((frame) => frame.kind),
	);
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
// edge `/hooks/chat-stream` gate accepts GET and forwards the method with the
// query (run_id/last_event_id) and Last-Event-ID header preserved.
{
	const run = await edgeFetch(
		tediRequest("/hooks/chat-stream?run_id=r-1&last_event_id=r-1%3A3", {
			method: "GET",
			serviceBinding: true,
			headers: { "Last-Event-ID": "r-1:3" },
		}),
	);
	assert.equal(run.response.status, 200);
	const [forward] = run.forwarded;
	assert.ok(forward);
	assert.equal(forward.method, "GET");
	assert.equal(forward.body, null, "GET resume forwards no body");
	const forwardUrl = new URL(forward.url);
	assert.equal(forwardUrl.pathname, "/__internal/chat/stream");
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
	assert.equal(post.forwarded[0]?.method, "POST");
	assert.deepEqual(await post.forwarded[0]?.json(), { text: "hi" });

	const publicCaller = await edgeFetch(
		tediRequest("/hooks/chat-stream?run_id=r-1", { method: "GET" }),
	);
	assert.equal(publicCaller.response.status, 403);
	assert.equal(publicCaller.forwarded.length, 0);
}

console.log("chat-stream-resume-endpoint OK");
