import type { FrameSink } from "./chat-stream-hub";
import type { RuntimeChannelsHost } from "./runtime-channels-host";
import { parseLastEventId } from "./sse-resume";

function chatStreamResponse(source: UnderlyingSource<Uint8Array>): Response {
	return new Response(new ReadableStream<Uint8Array>(source), {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-store",
			"X-Accel-Buffering": "no",
		},
	});
}

/** A pre-run error has no event ID because there is no stream to resume. */
export function chatStreamErrorResponse(message: string): Response {
	return chatStreamResponse({
		start(controller) {
			controller.enqueue(
				new TextEncoder().encode(
					`data: ${JSON.stringify({ kind: "error", message })}\n\n`,
				),
			);
			controller.close();
		},
	});
}

/** Start the pump after registering the primary sink. Cancel only detaches that sink. */
export function openChatStream(
	this: Pick<
		RuntimeChannelsHost,
		"chatStreamHub" | "ctx" | "sseControllerSink"
	>,
	runId: string,
	runTurn: () => Promise<void>,
): Response {
	let primarySink: FrameSink | null = null;
	return chatStreamResponse({
		start: (controller) => {
			primarySink = this.sseControllerSink(controller);
			this.chatStreamHub.openRun(runId, primarySink);
			this.ctx.waitUntil(runTurn());
		},
		cancel: () => {
			if (primarySink) this.chatStreamHub.detach(runId, primarySink);
		},
	});
}

/** Adapt a ReadableStream controller to a hub {@link FrameSink}. */
export function sseControllerSink(
	this: Pick<RuntimeChannelsHost, "sseFrameEncoder">,
	controller: ReadableStreamDefaultController<Uint8Array>,
): FrameSink {
	this.sseFrameEncoder ??= new TextEncoder();
	const enc = this.sseFrameEncoder;
	return {
		// A write to a closed/cancelled controller THROWS — `ChatStreamHub`
		// catches it and drops the dead sink; that is how a disconnected client
		// is pruned from the live fan-out.
		write: (chunk) => controller.enqueue(enc.encode(chunk)),
		close: () => {
			try {
				controller.close();
			} catch {
				/* idempotent */
			}
		},
	};
}

/**
 * GET `/__internal/chat/stream?run_id=…` — RESUME a chat turn's SSE stream.
 * The initiating turn is a POST (message body); this GET lets a reconnecting
 * `EventSource` re-attach with its `Last-Event-ID` (header, or `?last_event_id=`
 * fallback) and receive exactly the missed frames then the live continuation.
 * No message, no turn kicked — pure attach to the in-memory chat stream hub.
 * `no-run` (unknown run, or the DO evicted its buffer) → a typed `error` frame
 * so the client re-sends rather than hanging.
 */
export function resumeChatStream(
	this: Pick<RuntimeChannelsHost, "chatStreamHub" | "sseControllerSink">,
	request: Request,
	url: URL,
): Response {
	const runId = (url.searchParams.get("run_id") ?? "").trim();
	if (!runId) {
		return Response.json(
			{ ok: false, error: "run_id is required" },
			{ status: 400 },
		);
	}
	// First connect (no Last-Event-ID) → deliver the whole buffered stream from
	// seq 0 then go live: synthesize `seq:-1` so `resolve` replays every frame
	// after -1 (all of them). A real reconnect carries the header.
	const headerId = parseLastEventId(
		request.headers.get("Last-Event-ID") ??
			url.searchParams.get("last_event_id"),
	);
	const lastEventId = headerId ?? { runId, seq: -1 };
	const hub = this.chatStreamHub;
	let sink: FrameSink | null = null;
	return chatStreamResponse({
		start: (controller) => {
			sink = this.sseControllerSink(controller);
			const res = hub.attach(runId, sink, lastEventId);
			if (res.outcome === "fresh") {
				// No buffer to resume from (evicted / unknown / too far behind).
				// Tell the client to re-send the turn; keep the frame contract.
				try {
					sink.write(
						`data: ${JSON.stringify({ kind: "error", message: "stream_unavailable", reason: res.reason, recoverable: true })}\n\n`,
					);
				} catch {
					/* controller already gone */
				}
				try {
					controller.close();
				} catch {
					/* idempotent */
				}
			}
			// "attached-live" → sink stays subscribed for the continuation.
			// "replayed-terminated" → attach already replayed the tail + closed.
		},
		cancel: () => {
			if (sink) hub.detach(runId, sink);
		},
	});
}
