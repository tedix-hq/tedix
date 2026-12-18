import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { ACTING_USER_HEADER } from "./mcp-authorization";
import type { VoiceCallContext } from "./voice-call-session";

type TurnConsult = { mode: "turn"; text: string; client_request_id: string };
type RecapConsult = { mode: "recap"; recap: string; client_request_id: string };

/** Consult the same AgentTediDO and session used by typed chat. */
function fetchVoiceConsult(
	env: Cloudflare.Env,
	call: VoiceCallContext,
	body: TurnConsult | RecapConsult,
): Promise<Response> {
	const stub = durableObjectStubByName(
		(env as unknown as { TEDI_AGENT: DurableObjectNamespace }).TEDI_AGENT,
		env,
		call.isolateAgentId,
	);
	const req = new Request(
		`https://isolate.internal/__internal/voice/consult?slug=${encodeURIComponent(call.slug)}`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(body.mode === "turn" ? { Accept: "text/event-stream" } : {}),
				"X-Service-Binding": "true",
				"X-Tedi-Slug": call.slug,
				...(call.userId ? { [ACTING_USER_HEADER]: call.userId } : {}),
			},
			body: JSON.stringify({ session_key: call.sessionKey, ...body }),
		},
	);
	return stub.fetch(req);
}

/** Yield assistant deltas from the canonical turn's SSE stream. */
export async function* streamVoiceConsult(
	env: Cloudflare.Env,
	call: VoiceCallContext,
	body: TurnConsult,
	signal: AbortSignal,
): AsyncGenerator<string> {
	const res = await fetchVoiceConsult(env, call, body);
	if (!res.ok || !res.body) {
		const detail = res.ok
			? "no stream body"
			: `${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`;
		throw new Error(`voice consult stream failed: ${detail}`);
	}
	const reader = res.body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			if (signal.aborted) break;
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let sep = buffer.indexOf("\n\n");
			while (sep !== -1) {
				const rawEvent = buffer.slice(0, sep);
				buffer = buffer.slice(sep + 2);
				const dataLine = rawEvent
					.split("\n")
					.find((line) => line.startsWith("data:"));
				if (dataLine) {
					let frame: { kind?: string; text?: string; message?: string };
					try {
						frame = JSON.parse(
							dataLine.slice(dataLine.indexOf(":") + 1).trim(),
						);
					} catch {
						frame = {};
					}
					if (frame.kind === "delta" && typeof frame.text === "string") {
						yield frame.text;
					} else if (frame.kind === "error") {
						throw new Error(frame.message ?? "voice consult error");
					}
					// kind "done": stream closes next; deltas already yielded.
				}
				sep = buffer.indexOf("\n\n");
			}
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
		try {
			await reader.cancel();
		} catch {
			/* best effort */
		}
	}
}

export async function sendVoiceRecap(
	env: Cloudflare.Env,
	call: VoiceCallContext,
	body: RecapConsult,
): Promise<unknown> {
	const res = await fetchVoiceConsult(env, call, body);
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(
			`voice consult failed: ${res.status} ${text.slice(0, 200)}`,
		);
	}
	return res.json();
}
