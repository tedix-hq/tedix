import {
	type RuntimeVoiceAdmission,
	type RuntimeVoiceAdmissionResult,
	type RuntimeVoiceCompletion,
	type VoiceBilling,
	type VoiceRouteRequest,
	VoiceBillingRefusal,
	releaseVoiceHold,
	settleVoiceHold,
	workersAiVoiceDeploymentScope,
} from "@tedix/voice/billing";

/**
 * Providers admission for a runtime speech call, decided by the API: the
 * organization's own key or Tedix's account, residency on that route, spend
 * limits and credit caps, and any move after a failed route.
 */
export function runtimeVoiceBilling(
	env: Pick<Cloudflare.Env, "API_SERVICE">,
	subject: Omit<RuntimeVoiceAdmission, "request">,
): VoiceBilling {
	return {
		async admit(request) {
			if (!env.API_SERVICE || !subject.organizationId)
				throw new Error("Voice admission is unavailable");
			const api = env.API_SERVICE as unknown as {
				reserveRuntimeVoice(
					input: RuntimeVoiceAdmission,
				): Promise<RuntimeVoiceAdmissionResult>;
				finishRuntimeVoice(input: RuntimeVoiceCompletion): Promise<void>;
			};
			const decision = await api.reserveRuntimeVoice({
				organizationId: subject.organizationId,
				tediId: subject.tediId,
				userId: subject.userId,
				request,
			});
			if ("refusal" in decision) {
				const { code, message } = decision.refusal;
				throw new VoiceBillingRefusal(code, message);
			}
			if (!decision.route) return null;
			const receipt = {
				organizationId: subject.organizationId,
				tediId: subject.tediId,
				receipt: decision.receipt,
			};
			return {
				...decision.route,
				hold: {
					settle: (usage) => api.finishRuntimeVoice({ ...receipt, usage }),
					release: (reason) => api.finishRuntimeVoice({ ...receipt, reason }),
				},
			};
		},
	};
}

/**
 * Admit a live-call attempt, which can run only on Tedix's Workers AI.
 * Deployments that settle credits elsewhere record live usage themselves.
 */
export async function admitLiveVoice(
	env: Pick<Cloudflare.Env, "API_SERVICE" | "TEDIX_BILLING_SETTLEMENT_MODE"> & {
		AI_GATEWAY_ACCOUNT_ID?: string;
	},
	subject: Omit<RuntimeVoiceAdmission, "request">,
	request: Pick<
		VoiceRouteRequest,
		"usageKind" | "unit" | "estimatedQuantity"
	> & { model: string },
) {
	const mode = env.TEDIX_BILLING_SETTLEMENT_MODE;
	if (mode === "external" || mode === "disabled") return undefined;
	const route = await runtimeVoiceBilling(env, subject).admit({
		callId: crypto.randomUUID(),
		usageKind: request.usageKind,
		unit: request.unit,
		estimatedQuantity: request.estimatedQuantity,
		candidates: [
			{
				provider: "workers-ai",
				model: request.model,
				deploymentScope: workersAiVoiceDeploymentScope(env),
			},
		],
		ownKeys: false,
	});
	if (!route) throw new Error("Live voice has no admitted route");
	return route.hold;
}

type WorkersAiRunner = {
	run(
		model: string,
		input: Record<string, unknown>,
		options?: Record<string, unknown>,
	): Promise<unknown>;
};

// Each provider connection has a finite hold. The transcriber can reopen a
// connection after this one closes, with a new admission for that connection.
const MAX_STREAM_SECONDS = 300;

export function billStreamingTranscription(
	ai: WorkersAiRunner,
	env: Cloudflare.Env,
	subject: Omit<RuntimeVoiceAdmission, "request"> | undefined,
	waitUntil: (work: Promise<void>) => void,
): WorkersAiRunner {
	return {
		async run(model, input, options) {
			if (!subject)
				throw new Error("Missing attribution for live transcription");
			const hold = await admitLiveVoice(env, subject, {
				model,
				usageKind: "voice_stt",
				unit: "seconds",
				estimatedQuantity: MAX_STREAM_SECONDS,
			});
			if (!hold) return ai.run(model, input, options);
			let result: unknown;
			try {
				result = await ai.run(model, input, options);
			} catch (error) {
				await releaseVoiceHold(hold, "provider_failed", "voice-stt");
				throw error;
			}
			const socket = result instanceof Response ? result.webSocket : null;
			if (!socket) {
				await releaseVoiceHold(hold, "provider_failed", "voice-stt");
				return result;
			}
			const startedAt = Date.now();
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				const quantity = Math.max(
					1,
					Math.ceil((Date.now() - startedAt) / 1000),
				);
				waitUntil(
					settleVoiceHold(hold, { quantity, measured: false }, "voice-stt"),
				);
			};
			const deadline = setTimeout(() => {
				if (socket.readyState === WebSocket.OPEN)
					socket.close(1000, "Voice reservation elapsed");
				finish();
			}, MAX_STREAM_SECONDS * 1000);
			socket.addEventListener("close", finish, { once: true });
			return result;
		},
	};
}
