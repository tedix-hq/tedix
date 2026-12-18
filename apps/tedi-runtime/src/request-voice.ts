import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { actingMemberForRequest } from "./mcp-authorization";
import type { RuntimeRequestHost } from "./runtime-request-host";

// VoiceCallDO consults the canonical tedi loop for each voice turn and recap.
// A turn uses the chat SSE path so VoiceCallDO can synthesize speech as text
// arrives. A recap writes to the same conversation without calling the model.
export async function consultVoice(
	host: Pick<
		RuntimeRequestHost,
		"ensureIdentity" | "landVoiceRecap" | "streamChatTurn"
	>,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!isServiceBinding(request.headers)) {
		return Response.json(
			{ ok: false, error: "Internal route" },
			{ status: 403 },
		);
	}
	await host.ensureIdentity(hints);
	let payload: {
		mode?: "turn" | "recap";
		session_key?: string;
		text?: string;
		recap?: string;
		client_request_id?: string;
	};
	try {
		payload = (await request.json()) as typeof payload;
	} catch {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const sessionKey = payload.session_key || DEFAULT_SESSION_KEY;
	const clientRequestId = (payload.client_request_id ?? "").trim();
	if (!clientRequestId) {
		return Response.json(
			{ ok: false, error: "client_request_id is required" },
			{ status: 400 },
		);
	}
	const mode = payload.mode ?? "turn";
	try {
		if (mode === "recap") {
			const recap = (payload.recap ?? payload.text ?? "").trim();
			if (!recap) {
				return Response.json(
					{ ok: false, error: "recap is required" },
					{ status: 400 },
				);
			}
			const result = await host.landVoiceRecap({
				sessionKey,
				recap,
				clientRequestId,
			});
			return Response.json(result);
		}
		const text = (payload.text ?? "").trim();
		if (!text) {
			return Response.json(
				{ ok: false, error: "text is required" },
				{ status: 400 },
			);
		}
		return await host.streamChatTurn({
			sessionKey,
			text,
			clientRequestId,
			origin: "voice",
			actingUserId: actingMemberForRequest(request),
		});
	} catch (err) {
		return Response.json(
			{
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			},
			{ status: 500 },
		);
	}
}
