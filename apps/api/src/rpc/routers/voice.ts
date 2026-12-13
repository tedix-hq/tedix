import { coreQueryDb } from "@tedix/db/core-store/scope";
import { requireUnrestrictedModelEgress } from "../../services/unrouted-model-egress";
import {
	createVoiceBilling,
	VoiceCreditRefusal,
} from "../../services/voice-billing";
import { implement } from "@orpc/server";
import { voiceContract } from "@tedix/api-contract/contracts/voice";
import {
	getTediById,
	getTediByIdForOrganization,
} from "@tedix/db/queries/tedis";
import { synthesizeSpeech, type VoiceTtsEnv } from "@tedix/voice/tts";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { requireOrgId } from "../org-scope";

const voiceOs = implement(voiceContract).$context<BaseContext>();
const authed = voiceOs.use(withAuth);

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		const chunk = bytes.subarray(offset, offset + chunkSize);
		binary += String.fromCharCode(...chunk);
	}
	return btoa(binary);
}

async function authorizeSpokenReplySubject(
	context: BaseContext,
	subject: { type: "kernel" } | { type: "tedi"; tediId: string },
): Promise<{ organizationId: string; tediId: string | null }> {
	if (subject.type === "kernel") {
		return { organizationId: requireOrgId(context), tediId: null };
	}

	if (context.tediId && context.tediId !== subject.tediId) {
		throw createError(ErrorCodes.FORBIDDEN, "Access denied to this tedi");
	}
	// A tedi may speak as itself without an organization; everyone else reads
	// the tedi only inside their own organization.
	const tedi =
		!context.organizationId && context.tediId
			? await getTediById(context.db, subject.tediId)
			: await getTediByIdForOrganization(
					context.db,
					subject.tediId,
					requireOrgId(context),
				);
	if (!tedi) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
	return { organizationId: tedi.organizationId, tediId: tedi.id };
}

export const voiceContractRouter = voiceOs.router({
	synthesizeSpokenReply: authed.synthesizeSpokenReply
		.use(AUTHZ.tedisRead)
		.handler(async ({ context, input }) => {
			const { organizationId, tediId } = await authorizeSpokenReplySubject(
				context,
				input.subject,
			);
			try {
				await requireUnrestrictedModelEgress(
					coreQueryDb(context.env),
					organizationId,
					"Speech synthesis",
				);
				const speech = await synthesizeSpeech(
					context.env as unknown as VoiceTtsEnv,
					{
						text: input.text,
						voice: input.voice,
						gatewayMetadata: {
							orgId: organizationId,
							tediId: tediId ?? undefined,
						},
						billing: createVoiceBilling({
							env: context.env,
							organizationId,
							tediId,
							userId:
								context.authType === "user" ? context.user?.sub : undefined,
							source: tediId ? "operator" : "kernel",
						}),
					},
				);
				return {
					audioBase64: bytesToBase64(speech.audio),
					mimeType: speech.mimeType,
					provider: speech.provider,
				};
			} catch (error) {
				if (error instanceof VoiceCreditRefusal)
					throw createError(ErrorCodes.FORBIDDEN, error.message);
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					error instanceof Error ? error.message : "TTS failed",
				);
			}
		}),
});
