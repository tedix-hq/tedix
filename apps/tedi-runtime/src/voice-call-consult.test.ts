import assert from "node:assert/strict";
import { sendVoiceRecap, streamVoiceConsult } from "./voice-call-consult";
import type { VoiceCallContext } from "./voice-call-session";

const call: VoiceCallContext = {
	slug: "test&voice",
	isolateAgentId: "isolate-test",
	tediId: "tedi-test",
	organizationId: "org-test",
	userId: "user-test",
	sessionKey: "conversation-test",
	callId: "call-test",
	startedAt: 0,
	ttsCount: 0,
};
const turn = {
	mode: "turn",
	text: "Hello",
	client_request_id: "turn-test",
} as const;
const recap = {
	mode: "recap",
	recap: "Summary",
	client_request_id: "recap-test",
} as const;
let streamCancelled = false;
const requests: Request[] = [];
const env = {
	TEDI_AGENT: {
		getByName(name: string) {
			assert.equal(name, call.isolateAgentId);
			return {
				async fetch(request: Request) {
					requests.push(request);
					if (request.headers.get("Accept") !== "text/event-stream") {
						return Response.json({ ok: true });
					}
					const encoder = new TextEncoder();
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(encoder.encode('data: {"kind":"delta",'));
								controller.enqueue(encoder.encode('"text":"Hello"}\n\n'));
							},
							cancel() {
								streamCancelled = true;
							},
						}),
					);
				},
			};
		},
	},
} as unknown as Cloudflare.Env;

const abort = new AbortController();
const stream = streamVoiceConsult(env, call, turn, abort.signal);
assert.deepEqual(await stream.next(), { value: "Hello", done: false });
const pendingRead = stream.next();
abort.abort();
assert.equal((await pendingRead).done, true);
assert.equal(streamCancelled, true);
assert.deepEqual(await sendVoiceRecap(env, call, recap), { ok: true });

assert.equal(requests.length, 2);
for (const [index, payload] of [turn, recap].entries()) {
	const request = requests[index]!;
	const url = new URL(request.url);
	assert.equal(url.pathname, "/__internal/voice/consult");
	assert.equal(url.searchParams.get("slug"), call.slug);
	assert.equal(request.method, "POST");
	assert.equal(request.headers.get("X-Service-Binding"), "true");
	assert.equal(request.headers.get("X-Tedi-Slug"), call.slug);
	assert.equal(request.headers.get("X-Tedix-Acting-User"), call.userId);
	assert.equal(
		request.headers.get("Accept"),
		payload.mode === "turn" ? "text/event-stream" : null,
	);
	assert.deepEqual(await request.json(), {
		session_key: call.sessionKey,
		...payload,
	});
}
