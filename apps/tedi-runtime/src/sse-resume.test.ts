/**
 * Gate proof for the SSE resumability contract: the `Last-Event-ID` wire
 * format, cursor validation, the runid-mismatch fresh-stream fallback, and the
 * bounded window that never hands a client a gap. The live reconnect journey,
 * terminal-tail replay and grace eviction are proven through the hub in
 * `chat-stream-hub.test.ts`.
 */
import assert from "node:assert/strict";
import { formatSseFrame, parseLastEventId, SseRunBuffer } from "./sse-resume";

const RUN = "tedi-1:chat:req-abc";

// Event-id line format: `id: {runId}:{seq}` then the data line.
{
	const wire = formatSseFrame(RUN, 3, { kind: "delta", text: "hi" });
	assert.equal(wire, `id: ${RUN}:3\ndata: {"kind":"delta","text":"hi"}\n\n`);
}

// parseLastEventId splits on the LAST colon (runId itself contains colons).
{
	assert.deepEqual(parseLastEventId(`${RUN}:7`), { runId: RUN, seq: 7 });
	assert.equal(parseLastEventId(null), null);
	assert.equal(parseLastEventId(`${RUN}:`), null); // no seq
	assert.equal(parseLastEventId(`${RUN}:x`), null); // non-numeric
	assert.equal(parseLastEventId("noseq"), null);
}

// A cursor must refer to an emitted frame, even before the first append.
{
	const buf = new SseRunBuffer(RUN);
	const fresh = { mode: "fresh", reason: "no-buffer" };
	assert.deepEqual(buf.resolve(parseLastEventId(`${RUN}:0`)), fresh);
	buf.append({ kind: "delta", text: "a" });
	for (const seq of [1, 10, Number.MAX_SAFE_INTEGER]) {
		assert.deepEqual(buf.resolve(parseLastEventId(`${RUN}:${seq}`)), fresh);
	}
	assert.deepEqual(buf.resolve(parseLastEventId(`${RUN}:0`)), {
		mode: "replay",
		frames: [],
		terminated: false,
	});
	buf.append({ kind: "done", text: "a" });
	assert.deepEqual(buf.resolve(parseLastEventId(`${RUN}:2`)), fresh);
	assert.deepEqual(buf.resolve(parseLastEventId(`${RUN}:1`)), {
		mode: "replay",
		frames: [],
		terminated: true,
	});
}

// No header, or a header from a DIFFERENT run (a new turn started), is fresh,
// not a bogus replay against the wrong run.
{
	const buf = new SseRunBuffer(RUN);
	buf.append({ kind: "delta", text: "a" });
	assert.deepEqual(buf.resolve(null), { mode: "fresh", reason: "no-header" });
	assert.deepEqual(buf.resolve(parseLastEventId("tedi-1:chat:OTHER:0")), {
		mode: "fresh",
		reason: "runid-mismatch",
	});
}

// Bounded window: overflow drops OLDEST frames, seq stays monotonic, and a
// client behind the retained head is forced fresh (never handed a gap).
{
	const buf = new SseRunBuffer(RUN, 3); // keep only 3 frames
	for (const t of ["a", "b", "c", "d", "e"])
		buf.append({ kind: "delta", text: t });
	// Retained: seqs 2,3,4 ("c","d","e").
	for (const seq of [1, 2, 3, 4]) {
		assert.deepEqual(buf.resolve(parseLastEventId(`${RUN}:${seq}`)), {
			mode: "replay",
			frames: ["c", "d", "e"]
				.map((text, index) => ({
					seq: index + 2,
					frame: { kind: "delta", text },
				}))
				.filter((frame) => frame.seq > seq),
			terminated: false,
		});
	}
	// Client at seq 0 is behind the retained head → fresh (a replay would skip 1).
	assert.deepEqual(buf.resolve(parseLastEventId(`${RUN}:0`)), {
		mode: "fresh",
		reason: "no-buffer",
	});
}
