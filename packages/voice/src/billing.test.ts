import assert from "node:assert/strict";

import type {
	VoiceBilling,
	VoiceBillingAttempt,
	VoiceUsageMeasurement,
} from "./billing";
import { type AudioAttachment, transcribeAudioAttachment } from "./stt";

type Event =
	| { type: "admit"; attempt: VoiceBillingAttempt }
	| { type: "settle"; provider: string; usage: VoiceUsageMeasurement }
	| { type: "release"; provider: string; reason: string };

function recordingBilling(refuse?: (attempt: VoiceBillingAttempt) => boolean): {
	billing: VoiceBilling;
	events: Event[];
} {
	const events: Event[] = [];
	return {
		events,
		billing: {
			async admit(attempt) {
				events.push({ type: "admit", attempt });
				if (refuse?.(attempt))
					throw new Error(
						"Inference blocked by billing policy: monthly_credit_limit_reached",
					);
				return {
					async settle(usage) {
						events.push({ type: "settle", provider: attempt.provider, usage });
					},
					async release(reason) {
						events.push({
							type: "release",
							provider: attempt.provider,
							reason,
						});
					},
				};
			},
		},
	};
}

function stubAi(result: unknown, calls: unknown[] = []): Ai {
	return {
		run: async (...args: unknown[]) => {
			calls.push(args);
			return result;
		},
	} as unknown as Ai;
}

// 3,000 bytes of audio: at the 12 kbps floor that bounds the clip at 2 s.
const AUDIO: AudioAttachment = {
	type: "audio",
	content: btoa("x".repeat(3_000)),
	fileName: "note.webm",
	mimeType: "audio/webm",
};

const azureEnv = {
	AZURE_OPENAI_RESOURCE: "MyResource",
	AZURE_OPENAI_STT_DEPLOYMENT: "gpt-transcribe",
	AI_GATEWAY_ACCOUNT_ID: "acct",
	AI_GATEWAY_LLM_ID: "gw",
	CF_AI_GATEWAY_TOKEN: "token",
};

const originalFetch = globalThis.fetch;

async function run() {
	// Workers AI transcription: admitted for the size bound, settled on the
	// measured length whisper reports.
	{
		const { billing, events } = recordingBilling();
		const result = await transcribeAudioAttachment(
			{
				AI: stubAi({ text: "hi", words: [{ end: 0.4 }, { end: 1.2 }] }),
				AI_GATEWAY_ACCOUNT_ID: "acct",
			},
			AUDIO,
			{ billing },
		);
		assert.equal(result.provider, "workers-ai");
		assert.deepEqual(events, [
			{
				type: "admit",
				attempt: {
					provider: "workers-ai",
					model: "@cf/openai/whisper",
					deploymentScope: '["workers-ai","acct"]',
					usageKind: "voice_stt",
					unit: "seconds",
					estimatedQuantity: 2,
				},
			},
			{
				type: "settle",
				provider: "workers-ai",
				usage: { quantity: 2, measured: true },
			},
		]);
	}

	// A failed Azure attempt releases its hold before Workers AI is admitted.
	{
		const { billing, events } = recordingBilling();
		const warn = console.warn;
		console.warn = () => {};
		globalThis.fetch = (async () =>
			new Response("DeploymentNotFound", { status: 404 })) as typeof fetch;
		const result = await transcribeAudioAttachment(
			{ AI: stubAi({ text: "rescued" }), ...azureEnv },
			AUDIO,
			{ billing },
		);
		console.warn = warn;
		assert.equal(result.provider, "workers-ai");
		assert.deepEqual(
			events.map((event) =>
				event.type === "admit"
					? `admit:${event.attempt.provider}`
					: `${event.type}:${event.provider}`,
			),
			[
				"admit:azure-openai",
				"release:azure-openai",
				"admit:workers-ai",
				"settle:workers-ai",
			],
		);
	}

	// A refusal stops the call: no provider request and no fallback.
	{
		const { billing, events } = recordingBilling(() => true);
		let fetched = false;
		const aiCalls: unknown[] = [];
		globalThis.fetch = (async () => {
			fetched = true;
			return new Response("{}");
		}) as typeof fetch;
		await assert.rejects(
			transcribeAudioAttachment(
				{ AI: stubAi({ text: "x" }, aiCalls), ...azureEnv },
				AUDIO,
				{ billing },
			),
			/billing policy: monthly_credit_limit_reached/,
		);
		assert.equal(fetched, false);
		assert.equal(aiCalls.length, 0);
		assert.equal(events.length, 1);
	}
}

try {
	await run();
	console.log("voice/billing.test.ts: all assertions passed");
} finally {
	globalThis.fetch = originalFetch;
}
