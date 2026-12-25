import { totalmem } from "node:os";
import { isRecord } from "@tedix/api-contract/utils/is-record";

type LocalFetch = (url: string, init: RequestInit) => Promise<Response>;

const GIB = 1024 ** 3;
const MAX_MODELS = 20;

/** How each model grows, by digest; null when its description doesn't say. */
const shapes = new Map<string, ModelShape | null>();
/** The context each model last ran with, by port and model name. */
const seenContexts = new Map<string, number>();

type ModelShape = {
	bytesPerToken: number;
	maxContext: number;
	context?: number;
};

/**
 * The context Ollama gives a model when nobody set one. Ollama picks it from
 * the memory macOS lets the GPU use, about three quarters of the total:
 * https://docs.ollama.com/context-length. Where the tier is uncertain, this
 * takes the smaller one, so a doubtful case shows no warning.
 */
function defaultContext(totalBytes: number): number {
	if (totalBytes >= 64 * GIB) return 262_144;
	return totalBytes >= 36 * GIB ? 32_768 : 4_096;
}

/**
 * How a model's memory grows with its context, from Ollama's own description:
 * every layer keeps a key and a value per token, 16 bits each. Models that
 * keep only part of the context (sliding window, recurrent or compressed
 * layers) need less, so they are left to the reading of the loaded model.
 */
function modelShape(show: unknown): ModelShape | null {
	const info =
		isRecord(show) && isRecord(show.model_info) ? show.model_info : {};
	const arch = info["general.architecture"];
	if (
		Object.keys(info).some((key) =>
			/sliding_window|\.ssm\.|full_attention_interval|shared_kv|recurrent|_mla$|kv_lora/.test(
				key,
			),
		)
	)
		return null;
	const number = (key: string) => {
		const value = info[`${arch}.${key}`];
		return typeof value === "number" && value > 0 ? value : undefined;
	};
	const layers = number("block_count");
	const heads = number("attention.head_count");
	const kvHeads = number("attention.head_count_kv") ?? heads;
	const width = number("embedding_length");
	const headSize = width && heads ? width / heads : undefined;
	const key = number("attention.key_length") ?? headSize;
	const value = number("attention.value_length") ?? headSize;
	const maxContext = number("context_length");
	if (!layers || !kvHeads || !key || !value || !maxContext) return null;
	const parameters = isRecord(show) ? show.parameters : undefined;
	const own =
		typeof parameters === "string"
			? /^num_ctx\s+(\d+)/m.exec(parameters)?.[1]
			: undefined;
	return {
		bytesPerToken: layers * kvHeads * (key + value) * 2,
		maxContext,
		context: own ? Number(own) : undefined,
	};
}

/**
 * One plain sentence when Ollama's models take, or would take, more than half
 * of this Mac's memory; undefined otherwise. Reads Ollama only: it never loads
 * a model and never changes a setting.
 */
export async function ollamaMemoryNotice(
	port: number,
	ids: readonly string[],
	transport: LocalFetch = fetch,
	totalBytes: number = totalmem(),
): Promise<string | undefined> {
	const read = async (path: string, body?: unknown): Promise<unknown> => {
		const response = await transport(`http://127.0.0.1:${port}${path}`, {
			...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
			redirect: "error",
			signal: AbortSignal.timeout(1500),
		});
		if (!response.ok) throw new Error(`Ollama answered ${response.status}`);
		return response.json();
	};
	const list = async (path: string) => {
		const body = await read(path);
		return isRecord(body) && Array.isArray(body.models)
			? body.models.filter(isRecord)
			: [];
	};
	const gb = (bytes: number) => Math.round(bytes / GIB);
	try {
		const loaded = await list("/api/ps");
		let used = 0;
		const names: string[] = [];
		for (const { name, size, context_length: context } of loaded) {
			if (typeof name !== "string" || typeof size !== "number") continue;
			used += size;
			names.push(name);
			if (typeof context === "number" && context > 0)
				seenContexts.set(`${port}:${name}`, context);
		}
		if (used > totalBytes / 2)
			return `Ollama is using about ${gb(used)} GB of this Mac’s ${gb(totalBytes)} GB of memory for ${names.join(", ")}. Set a smaller context length in Ollama’s settings to limit it.`;

		const heavy = (
			await Promise.all(
				(await list("/api/tags"))
					.filter(
						({ name }) =>
							typeof name === "string" &&
							ids.includes(name) &&
							!names.includes(name),
					)
					.slice(0, MAX_MODELS)
					.map(async ({ name, size, digest }) => {
						if (typeof size !== "number" || typeof digest !== "string")
							return [];
						let shape = shapes.get(digest);
						if (shape === undefined) {
							shape = modelShape(await read("/api/show", { model: name }));
							shapes.set(digest, shape);
						}
						if (!shape) return [];
						const context = Math.min(
							shape.maxContext,
							shape.context ??
								seenContexts.get(`${port}:${String(name)}`) ??
								defaultContext(totalBytes),
						);
						const bytes = size + context * shape.bytesPerToken;
						return bytes > totalBytes / 2
							? [`${String(name)} about ${gb(bytes)} GB`]
							: [];
					}),
			)
		).flat();
		if (!heavy.length) return undefined;
		const shown = heavy.slice(0, 3).join(", ");
		const more = heavy.length > 3 ? ` and ${heavy.length - 3} more` : "";
		return `With Ollama’s usual context length, a model can take most of this Mac’s ${gb(totalBytes)} GB of memory: ${shown}${more}. Set a smaller context length in Ollama’s settings to limit it. Already set one? Tedix notices the next time it sees the model running.`;
	} catch {
		// Without a reading there is nothing to warn about.
		return undefined;
	}
}
