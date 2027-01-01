import { requireUnrestrictedModelEgress } from "../../services/unrouted-model-egress";
import { fetchLedgerGatewayCompletion } from "../../services/ledger-gateway-completion";
import { createVoiceBilling } from "../../services/voice-billing";
import { VoiceCreditRefusal } from "../../services/voice-credit-pricing";
import { implement } from "@orpc/server";
import { voiceContract } from "@tedix/api-contract/contracts/voice";
import type {
	ScreenContext,
	ScreenModel,
} from "@tedix/api-contract/utils/mac-control";
import { macStepRecords } from "@tedix/api-contract/utils/mac-step-stream";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import {
	getTediById,
	getTediByIdForOrganization,
} from "@tedix/db/queries/tedi-reads";
import { synthesizeSpeech, type VoiceTtsEnv } from "@tedix/voice/tts";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { requireOrgId, withOrg } from "../org-scope";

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

/** Admits and starts one screen analysis for the signed-in person. */
async function startMacPlan(
	context: BaseContext & { organizationId: string },
	screen: ScreenContext,
	options: { stream?: boolean; signal?: AbortSignal } = {},
	onAdmittedEgress?: () => void,
): Promise<Response> {
	if (context.authType !== "user" || !context.user?.sub)
		throw createError(ErrorCodes.FORBIDDEN, "Sign in to Tedix on this Mac.");
	const { organizationId, user } = context;
	await requireUnrestrictedModelEgress(
		context.db,
		organizationId,
		"Control Mac",
		{ admitted: true },
	);
	onAdmittedEgress?.();
	const plan = (screenModel: ScreenModel) =>
		fetchLedgerGatewayCompletion(context.env, {
			screenModel,
			organizationId,
			userId: user.sub,
			source: "control-mac",
			billingSource: "kernel",
			screen,
			...options,
		});
	// Terra answers in less than half the time of Astra and found the same
	// targets in a comparison of invented screens (29 Dec 2026).
	let response = await plan("gpt-6.1-terra");
	// A rate limit rejects the inference before any Mac action is proposed.
	// Admit the second deployment separately against the same workspace policy.
	if (response?.status === 429) {
		await response.body?.cancel();
		response = await plan("gpt-6.3-astra");
	}
	if (!response?.ok) {
		await response?.body?.cancel();
		if (response?.status === 429)
			throw createError(
				ErrorCodes.TOO_MANY_REQUESTS,
				"Screen analysis is busy. Try again shortly.",
			);
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Tedix Cloud could not read the screen.",
		);
	}
	return response;
}
const noAction = () =>
	createError(ErrorCodes.SERVICE_UNAVAILABLE, "No screen action returned.");

/**
 * Splits one streamed plan into Tedix's part and the model's, in one log line
 * of durations only. `modelHeadersMs` includes admission, which logs its own
 * `inference_admission_phases` line on the same trace. Read both with
 * `bun run logs -- --service tedix-api --needle mac_plan_timing`.
 */
function macPlanTiming() {
	const startedAt = performance.now();
	const since = () => Math.round(performance.now() - startedAt);
	const marks: Record<string, number> = {};
	return {
		mark(name: "egressMs" | "modelHeadersMs") {
			marks[name] = since();
		},
		/** Logs once the records end, fail or are no longer read. */
		async *records<T>(records: AsyncGenerator<T, void, void>) {
			try {
				for await (const record of records) {
					marks.firstStepMs ??= since();
					yield record;
				}
			} finally {
				console.log(
					JSON.stringify({
						_tr: "mac_plan_timing",
						...marks,
						totalMs: since(),
					}),
				);
			}
		},
	};
}

export const voiceContractRouter = voiceOs.router({
	// Desktop apps from before streamMacStep ask here.
	planMacStep: authed.planMacStep
		.use(AUTHZ.homeUse)
		.use(withOrg)
		.handler(async ({ context, input }) => {
			const response = await startMacPlan(context, input);
			const result = (await response.json()) as {
				output?: { content?: { type: string; text: string }[] }[];
			};
			const step = result.output
				?.flatMap((o) => o.content ?? [])
				.find((c) => c.type === "output_text")?.text;
			if (!step) throw noAction();
			return { step };
		}),
	streamMacStep: authed.streamMacStep
		.use(AUTHZ.homeUse)
		.use(withOrg)
		// Refusals and a busy model are answered before the stream opens.
		.handler(async ({ context, input, signal }) => {
			const timing = macPlanTiming();
			const response = await startMacPlan(
				context,
				input,
				{ stream: true, signal },
				() => timing.mark("egressMs"),
			);
			timing.mark("modelHeadersMs");
			return timing.records(
				macStepRecords(
					response,
					Boolean(input.steps && !input.teach),
					noAction,
					Boolean(input.steps && input.timedSteps && !input.teach),
					trackCoreStoreWork,
					Boolean(input.timeline?.recallRange),
					Boolean(input.steps && !input.teach && input.shortReplies),
				),
			);
		}),
	prepareMacStep: authed.prepareMacStep
		.use(AUTHZ.homeUse)
		.use(withOrg)
		.handler(async ({ context }) => {
			await requireUnrestrictedModelEgress(
				context.db,
				context.organizationId,
				"Control Mac",
				{ admitted: true },
			);
			return { ready: true as const };
		}),
	synthesizeSpokenReply: authed.synthesizeSpokenReply
		.use(AUTHZ.tedisRead)
		.handler(async ({ context, input }) => {
			const { organizationId, tediId } = await authorizeSpokenReplySubject(
				context,
				input.subject,
			);
			try {
				const speech = await synthesizeSpeech(context.env, {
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
						userId: context.authType === "user" ? context.user?.sub : undefined,
						source: tediId ? "operator" : "kernel",
					}),
				});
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
