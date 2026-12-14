import assert from "node:assert/strict";

import type {
	AdmittedVoiceRoute,
	VoiceBilling,
	VoiceRouteRequest,
	VoiceUsageMeasurement,
} from "./billing";
import { VoiceBillingRefusal } from "./billing";
import { type AudioAttachment, transcribeAudioAttachment } from "./stt";
import { synthesizeSpeech } from "./tts";

type Event =
	| { type: "admit"; request: VoiceRouteRequest }
	| { type: "settle"; providerId: string; usage: VoiceUsageMeasurement }
	| { type: "release"; providerId: string; reason: string };

/** Admission that hands out `routes` in order, one per admit call. */
function scriptedBilling(
	routes: Array<Omit<AdmittedVoiceRoute, "hold"> | "refuse" | null>,
): { billing: VoiceBilling; events: Event[] } {
	const events: Event[] = [];
	let next = 0;
	return {
		events,
		billing: {
			async admit(request) {
				events.push({ type: "admit", request });
				const route = routes[next++] ?? null;
				if (route === "refuse")
					throw new VoiceBillingRefusal(
						"provider_spend_limit_reached",
						"Team Azure reached its monthly spend limit",
					);
				if (!route) return null;
				return {
					...route,
					hold: {
						async settle(usage) {
							events.push({
								type: "settle",
								providerId: route.providerId,
								usage,
							});
						},
						async release(reason) {
							events.push({
								type: "release",
								providerId: route.providerId,
								reason,
							});
						},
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

const tenantAzure = {
	providerId: "key/azure-openai",
	provider: "azure-openai" as const,
	model: "gpt-transcribe",
	payer: "tenant" as const,
	tenant: { resource: "fictional-eu", apiKey: "tenant-key-123" },
};

const originalFetch = globalThis.fetch;

async function run() {
	const warn = console.warn;
	console.warn = () => {};

	// Admission asks with every candidate; Tedix's Azure scope only when the
	// gateway can serve it. An own Azure key runs on its own resource with its
	// key, never through Tedix's gateway, and settles the measured seconds.
	{
		const { billing, events } = scriptedBilling([tenantAzure]);
		const requests: Array<{ url: string; headers: Headers }> = [];
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			requests.push({ url: String(url), headers: new Headers(init.headers) });
			return Response.json({
				text: " hello ",
				usage: { type: "duration", seconds: 1.2 },
			});
		}) as typeof fetch;
		const result = await transcribeAudioAttachment(
			{ AI: stubAi({ text: "unused" }), AI_GATEWAY_ACCOUNT_ID: "acct" },
			AUDIO,
			{ billing },
		);
		assert.deepEqual(result, { text: "hello", provider: "azure" });
		assert.equal(
			requests[0]?.url,
			"https://fictional-eu.openai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-01-01-preview",
		);
		assert.equal(requests[0]?.headers.get("api-key"), "tenant-key-123");
		assert.equal(requests[0]?.headers.get("cf-aig-authorization"), null);
		const [admit] = events;
		assert.equal(admit?.type, "admit");
		if (admit?.type === "admit") {
			assert.deepEqual(admit.request.candidates, [
				{
					provider: "azure-openai",
					model: "gpt-transcribe",
					deploymentScope: null,
				},
				{
					provider: "workers-ai",
					model: "@cf/openai/whisper",
					deploymentScope: '["workers-ai","acct"]',
				},
			]);
			assert.equal(admit.request.estimatedQuantity, 2);
			assert.equal(admit.request.after, undefined);
		}
		assert.deepEqual(events[1], {
			type: "settle",
			providerId: "key/azure-openai",
			usage: { quantity: 2, measured: true },
		});
	}

	// A failed route releases its hold and asks admission for the next one,
	// naming the failed route; the admitted Tedix route then answers.
	{
		const { billing, events } = scriptedBilling([
			tenantAzure,
			{
				providerId: "tedix/workers-ai",
				provider: "workers-ai",
				model: "@cf/openai/whisper",
				payer: "tedix",
			},
		]);
		globalThis.fetch = (async () =>
			new Response("DeploymentNotFound", { status: 404 })) as typeof fetch;
		const result = await transcribeAudioAttachment(
			{ AI: stubAi({ text: "rescued" }), ...azureEnv },
			AUDIO,
			{ billing },
		);
		assert.equal(result.provider, "workers-ai");
		const [first, , second] = events;
		assert.ok(first?.type === "admit" && second?.type === "admit");
		assert.equal(second.request.callId, first.request.callId);
		assert.deepEqual(second.request.after, {
			providerId: "key/azure-openai",
			reason: "provider_failed",
		});
		assert.deepEqual(
			events.map((event) =>
				event.type === "admit" ? "admit" : `${event.type}:${event.providerId}`,
			),
			["admit", "release:key/azure-openai", "admit", "settle:tedix/workers-ai"],
		);
	}

	// When admission admits no move after the failure, the call fails with
	// the provider's error and runs nothing else.
	{
		const { billing } = scriptedBilling([tenantAzure, null]);
		const aiCalls: unknown[] = [];
		globalThis.fetch = (async () =>
			new Response("quota", { status: 429 })) as typeof fetch;
		await assert.rejects(
			transcribeAudioAttachment(
				{ AI: stubAi({ text: "x" }, aiCalls), ...azureEnv },
				AUDIO,
				{ billing },
			),
			/Azure STT failed \(429\)/,
		);
		assert.equal(aiCalls.length, 0);
	}

	// A refused route sends nothing.
	{
		const { billing, events } = scriptedBilling(["refuse"]);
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
			{ code: "provider_spend_limit_reached" },
		);
		assert.equal(fetched, false);
		assert.equal(aiCalls.length, 0);
		assert.equal(events.length, 1);
	}

	// Speech on an own Workers AI key runs on that account's REST API.
	{
		const { billing, events } = scriptedBilling([
			{
				providerId: "key/workers-ai",
				provider: "workers-ai",
				model: "@cf/deepgram/aura-1",
				payer: "tenant",
				tenant: { resource: "account-9", apiKey: "cf-token-123" },
			},
		]);
		const aiCalls: unknown[] = [];
		const requests: Array<{ url: string; auth: string | null }> = [];
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			requests.push({
				url: String(url),
				auth: new Headers(init.headers).get("authorization"),
			});
			return new Response(new Uint8Array([1, 2, 3]), {
				headers: { "content-type": "audio/mpeg" },
			});
		}) as typeof fetch;
		const speech = await synthesizeSpeech(
			{ AI: stubAi(new Uint8Array([9]), aiCalls), ...azureEnv },
			{ text: "Hallo", billing },
		);
		assert.equal(speech.provider, "workers-ai");
		assert.deepEqual([...speech.audio], [1, 2, 3]);
		assert.deepEqual(requests, [
			{
				url: "https://api.cloudflare.com/client/v4/accounts/account-9/ai/run/@cf/deepgram/aura-1",
				auth: "Bearer cf-token-123",
			},
		]);
		assert.equal(aiCalls.length, 0);
		assert.deepEqual(events.at(-1), {
			type: "settle",
			providerId: "key/workers-ai",
			usage: { quantity: 5, measured: true },
		});
	}

	console.warn = warn;
}

try {
	await run();
	console.log("voice/billing.test.ts: all assertions passed");
} finally {
	globalThis.fetch = originalFetch;
}
