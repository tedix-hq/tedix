import { createVoiceBilling } from "../services/voice-billing";
import { VoiceCreditRefusal } from "../services/voice-credit-pricing";
import { encodeBase64Audio, transcribeAudioAttachment } from "@tedix/voice/stt";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { dictationNames } from "./dictation-names";
import { authenticateKernelEdge } from "./edge-auth";
import { logKernelVoiceFailure } from "./kernel-voice-log";

const MAX_DICTATION_BYTES = 25 * 1024 * 1024;
const MAX_DICTATION_BODY_BYTES = MAX_DICTATION_BYTES + 8 * 1024; // Multipart headers and boundaries.

function audioTooLarge() {
	return Response.json(
		{ error: "Audio recording is too large" },
		{ status: 413 },
	);
}

export async function handleKernelVoiceTranscription(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	const auth = await authenticateKernelEdge(request, env);
	if (!auth.ok) return auth.response;
	let form: FormData;
	try {
		const body = await readBytesCapped(request, MAX_DICTATION_BODY_BYTES);
		if (body === null) return audioTooLarge();
		form = await new Response(body, {
			headers: { "content-type": request.headers.get("content-type") ?? "" },
		}).formData();
	} catch {
		return Response.json({ error: "Invalid audio upload" }, { status: 400 });
	}
	const file = form.get("file");
	if (!(file instanceof File) || file.size === 0)
		return Response.json({ error: "Audio file is required" }, { status: 400 });
	if (file.size > MAX_DICTATION_BYTES) return audioTooLarge();
	try {
		const result = await transcribeAudioAttachment(
			env,
			{
				type: "audio",
				content: encodeBase64Audio(new Uint8Array(await file.arrayBuffer())),
				fileName: file.name || "dictation.webm",
				mimeType: file.type || "audio/webm",
			},
			{
				names: await dictationNames(env, {
					organizationId: auth.identity.organizationId,
					userId: auth.identity.descopeUserId,
				}),
				gatewayMetadata: {
					orgId: auth.identity.organizationId,
					source: "composer-dictation",
				},
				billing: createVoiceBilling({
					env,
					organizationId: auth.identity.organizationId,
					userId: auth.identity.descopeUserId,
					source: "kernel",
				}),
			},
		);
		return Response.json(result);
	} catch (error) {
		if (error instanceof VoiceCreditRefusal)
			return Response.json(
				{ error: error.message, code: error.code },
				{ status: 403 },
			);
		logKernelVoiceFailure("voice.transcription_failed", error, {
			organizationId: auth.identity.organizationId,
		});
		const residencyFailure =
			error instanceof Error &&
			/^(EU_PROVIDER_|RESIDENCY_POLICY_)/.test(error.message);
		return Response.json(
			{ error: residencyFailure ? error.message : "Transcription failed" },
			{ status: residencyFailure ? 403 : 502 },
		);
	}
}
