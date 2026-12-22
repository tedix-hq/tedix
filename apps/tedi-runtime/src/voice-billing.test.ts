import assert from "node:assert/strict";
import type {
	RuntimeVoiceAdmission,
	RuntimeVoiceAdmissionResult,
	RuntimeVoiceCompletion,
	RuntimeVoiceReceipt,
} from "@tedix/voice/billing";
import { transcribeAudioAttachment } from "@tedix/voice/stt";
import {
	billStreamingTranscription,
	runtimeVoiceBilling,
} from "./voice-billing";

const subject = {
	organizationId: "org-1",
	tediId: "tedi-1",
	userId: "member-1",
};
const admissions: RuntimeVoiceAdmission[] = [];
const completions: RuntimeVoiceCompletion[] = [];
const pending: Promise<void>[] = [];
let decide: (input: RuntimeVoiceAdmission) => RuntimeVoiceAdmissionResult;
const receipt = (
	providerId: string,
	extra: Partial<RuntimeVoiceReceipt> = {},
): RuntimeVoiceReceipt => ({
	callId: "call-1",
	reservationId: null,
	providerId,
	provider: "workers-ai",
	model: "@cf/deepgram/flux",
	payer: "tedix",
	deploymentScope: '["workers-ai","account-1"]',
	providerResource: null,
	...extra,
});
const env = {
	TEDIX_BILLING_SETTLEMENT_MODE: "managed",
	AI_GATEWAY_ACCOUNT_ID: "account-1",
	API_SERVICE: {
		async reserveRuntimeVoice(input: RuntimeVoiceAdmission) {
			admissions.push(input);
			return decide(input);
		},
		async finishRuntimeVoice(input: RuntimeVoiceCompletion) {
			completions.push(input);
		},
	},
} as unknown as Cloudflare.Env;

// Live transcription: admitted on Tedix's Workers AI only, held for one
// connection, and settled once when the socket closes.
{
	decide = () => ({
		route: {
			providerId: "tedix/workers-ai",
			provider: "workers-ai",
			model: "@cf/deepgram/flux",
			payer: "tedix",
		},
		receipt: receipt("tedix/workers-ai", {
			reservationId: `reservation-${admissions.length}`,
		}),
	});
	const upstreamSocket = new EventTarget();
	const upgraded = Object.assign(new Response(null), {
		webSocket: upstreamSocket,
	});
	let calls = 0;
	let fail = false;
	const ai = billStreamingTranscription(
		{
			async run() {
				calls++;
				assert.equal(admissions.length, calls);
				if (fail) throw new Error("provider unavailable");
				return upgraded;
			},
		},
		env,
		subject,
		(work) => pending.push(work),
	);

	const model = "@cf/deepgram/flux";
	assert.equal(await ai.run(model, {}, { websocket: true }), upgraded);
	const [first] = admissions;
	assert.equal(first?.organizationId, subject.organizationId);
	assert.equal(first?.request.ownKeys, false);
	assert.deepEqual(first?.request.candidates, [
		{
			provider: "workers-ai",
			model,
			deploymentScope: '["workers-ai","account-1"]',
		},
	]);
	assert.equal(first?.request.estimatedQuantity, 300);
	upstreamSocket.dispatchEvent(new Event("close"));
	upstreamSocket.dispatchEvent(new Event("close"));
	await Promise.all(pending);
	assert.deepEqual(completions, [
		{
			organizationId: subject.organizationId,
			tediId: subject.tediId,
			receipt: receipt("tedix/workers-ai", { reservationId: "reservation-1" }),
			usage: { quantity: 1, measured: false },
		},
	]);

	fail = true;
	await assert.rejects(ai.run(model, {}), /provider unavailable/);
	assert.equal(
		(completions[1] as { reason?: string } | undefined)?.reason,
		"provider_failed",
	);

	decide = () => ({
		refusal: {
			code: "member_monthly_credit_cap_reached",
			message: "Member cap reached",
		},
	});
	await assert.rejects(ai.run(model, {}), {
		code: "member_monthly_credit_cap_reached",
	});
	assert.equal(calls, 2);
}

// Bill the tenant's receipt on success; on fallback, release it and bill Tedix.
{
	const AUDIO = {
		type: "audio" as const,
		content: btoa("x".repeat(3_000)),
		fileName: "note.webm",
		mimeType: "audio/webm",
	};
	const own = {
		providerId: "key/azure-openai",
		provider: "azure-openai" as const,
		model: "gpt-transcribe",
		payer: "tenant" as const,
	};
	const ownReceipt = receipt(own.providerId, {
		provider: "azure-openai",
		model: "gpt-transcribe",
		payer: "tenant",
		deploymentScope: null,
		providerResource: "fictional-team",
	});
	const billing = runtimeVoiceBilling(env, subject);
	const ownDecision = {
		route: {
			...own,
			tenant: { resource: "fictional-team", apiKey: "own-key-123" },
		},
		receipt: ownReceipt,
	};
	const originalFetch = globalThis.fetch;
	const originalWarn = console.warn;
	console.warn = () => {};
	let azureStatus = 200;
	let workersCalls = 0;
	const voiceEnv = {
		AI: {
			async run() {
				workersCalls++;
				return { text: "from tedix" };
			},
		} as unknown as Ai,
	};
	globalThis.fetch = (async () => {
		return azureStatus === 200
			? Response.json({ text: "from own key" })
			: new Response("quota", { status: azureStatus });
	}) as typeof fetch;
	try {
		admissions.length = 0;
		completions.length = 0;
		decide = () => ownDecision;
		await transcribeAudioAttachment(voiceEnv, AUDIO, { billing });
		assert.equal(workersCalls, 0);
		assert.equal(admissions[0]?.tediId, subject.tediId);
		assert.deepEqual(completions, [
			{
				organizationId: subject.organizationId,
				tediId: subject.tediId,
				receipt: ownReceipt,
				usage: { quantity: 2, measured: false },
			},
		]);

		completions.length = 0;
		azureStatus = 429;
		decide = (input) =>
			input.request.after
				? {
						route: {
							providerId: "tedix/workers-ai",
							provider: "workers-ai",
							model: "@cf/openai/whisper",
							payer: "tedix",
						},
						receipt: receipt("tedix/workers-ai", {
							model: "@cf/openai/whisper",
							reservationId: "reservation-9",
						}),
					}
				: ownDecision;
		await transcribeAudioAttachment(voiceEnv, AUDIO, { billing });
		assert.equal(workersCalls, 1);
		assert.deepEqual(
			completions.map((completion) => [
				completion.receipt.providerId,
				"reason" in completion ? completion.reason : "settled",
			]),
			[
				["key/azure-openai", "provider_failed"],
				["tedix/workers-ai", "settled"],
			],
		);
	} finally {
		globalThis.fetch = originalFetch;
		console.warn = originalWarn;
	}
}
