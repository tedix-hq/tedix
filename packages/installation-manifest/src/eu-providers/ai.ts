import {
	type AdapterContext,
	type EuCapability,
	euFetch,
	EuResidencyError,
	resolveEuRoute,
} from "./catalog";

/**
 * Stand-in for the Workers AI binding. Each call goes to the EU provider for its
 * kind of work (speech, embeddings, OCR, chat). A model with no EU equivalent
 * is refused; nothing is ever sent to Workers AI or another region.
 */

const API_VERSION = "2024-10-21";

export function capabilityForModel(model: string): EuCapability | null {
	if (/whisper|nova|flux/i.test(model)) return "speech";
	if (/bge|embed/i.test(model)) return "embeddings";
	if (/ocr|to-markdown|document/i.test(model)) return "ocr";
	if (/aura|tts|speech-synth/i.test(model)) return null;
	if (model.startsWith("@cf/") || model.startsWith("@hf/")) return "chat";
	return null;
}

type Body = Record<string, unknown>;

async function json(response: Response, what: string): Promise<unknown> {
	if (!response.ok)
		throw new Error(`EU ${what} provider returned HTTP ${response.status}`);
	return response.json();
}

export function createEuAiBinding(context: AdapterContext) {
	const now = () => (context.now ?? Date.now)();
	return {
		async run(model: string, body: Body = {}): Promise<unknown> {
			const capability = capabilityForModel(model);
			if (!capability)
				throw new EuResidencyError(
					"EU_PROVIDER_ROUTE_REQUIRED",
					`Model ${model} has no EU equivalent on this installation and is refused instead of falling back to Workers AI. No request was sent.`,
				);
			const route = resolveEuRoute(
				context.catalog,
				capability,
				context.secrets,
				now(),
				{ resource: true },
			);
			const deployment = encodeURIComponent(route.entry.resource!);
			const base = `/openai/deployments/${deployment}`;
			const headers = { "api-key": route.apiKey };
			if (capability === "embeddings") {
				const text = (body.text ?? body.input) as string | string[];
				const res = await euFetch(
					context,
					route,
					`${base}/embeddings?api-version=${API_VERSION}`,
					{
						method: "POST",
						headers: { ...headers, "content-type": "application/json" },
						body: JSON.stringify({ input: text }),
					},
				);
				const data = (await json(res, "embeddings")) as {
					data: { embedding: number[] }[];
				};
				return {
					shape: [data.data.length],
					data: data.data.map((d) => d.embedding),
				};
			}
			if (capability === "speech") {
				const audio = body.audio as number[] | ArrayBuffer | Uint8Array;
				const bytes =
					audio instanceof ArrayBuffer
						? new Uint8Array(audio)
						: Uint8Array.from(audio as ArrayLike<number>);
				const form = new FormData();
				form.set("file", new Blob([bytes]), "audio.webm");
				const res = await euFetch(
					context,
					route,
					`${base}/audio/transcriptions?api-version=${API_VERSION}`,
					{ method: "POST", headers, body: form },
				);
				const data = (await json(res, "speech")) as { text?: string };
				return { text: data.text ?? "" };
			}
			if (capability === "ocr") {
				const res = await euFetch(
					context,
					route,
					`${base}/chat/completions?api-version=${API_VERSION}`,
					{
						method: "POST",
						headers: { ...headers, "content-type": "application/json" },
						body: JSON.stringify({
							messages: [
								{
									role: "user",
									content: [
										{
											type: "text",
											text: "Transcribe all text in this document as Markdown.",
										},
										{
											type: "image_url",
											image_url: { url: String(body.image ?? body.url ?? "") },
										},
									],
								},
							],
						}),
					},
				);
				const data = (await json(res, "OCR")) as {
					choices: { message: { content: string } }[];
				};
				return { text: data.choices[0]?.message.content ?? "" };
			}
			const res = await euFetch(
				context,
				route,
				`${base}/chat/completions?api-version=${API_VERSION}`,
				{
					method: "POST",
					headers: { ...headers, "content-type": "application/json" },
					body: JSON.stringify({
						messages: body.messages ?? [{ role: "user", content: body.prompt }],
					}),
				},
			);
			const data = (await json(res, "chat")) as {
				choices: { message: { content: string } }[];
				usage?: { prompt_tokens: number; completion_tokens: number };
			};
			return {
				response: data.choices[0]?.message.content ?? "",
				...(data.usage ? { usage: data.usage } : {}),
			};
		},
	};
}
