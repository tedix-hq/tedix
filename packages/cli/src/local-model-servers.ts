import type { ReportedProviderStatus } from "@tedix/api-contract/schemas/dispatcher-health";

/**
 * Model servers a machine may run for its own use. Each is probed on its usual
 * loopback port; `TEDIX_LOCAL_MODEL_SERVERS` adds more OpenAI-compatible
 * servers as `name=http://127.0.0.1:8080/v1,other=http://localhost:9000/v1`
 * (MLX, llama.cpp, vLLM). Only addresses on this machine are probed.
 */
type LocalServer = {
	id: string;
	name: string;
	url: string;
	api: "ollama" | "openai";
};

const DEFAULT_SERVERS: LocalServer[] = [
	{
		id: "ollama",
		name: "Ollama",
		url: "http://127.0.0.1:11434/api/tags",
		api: "ollama",
	},
	{
		id: "lmstudio",
		name: "LM Studio",
		url: "http://127.0.0.1:1234/v1/models",
		api: "openai",
	},
];

/**
 * The smallest context, in tokens, that holds a lane's prompt. A lane prompt
 * with its instructions and tools measured 11,946 to 14,689 tokens.
 */
export const LANE_PROMPT_CONTEXT_TOKENS = 16_384;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function configuredLocalServers(
	env: NodeJS.ProcessEnv = process.env,
): LocalServer[] {
	const servers = [...DEFAULT_SERVERS];
	for (const entry of (env.TEDIX_LOCAL_MODEL_SERVERS ?? "").split(",")) {
		const [rawName, ...rest] = entry.trim().split("=");
		const name = rawName?.trim().toLowerCase();
		if (!name || !/^[a-z][a-z0-9-]{0,39}$/.test(name) || !rest.length) continue;
		try {
			const base = new URL(rest.join("="));
			if (!LOOPBACK.has(base.hostname) || !/^https?:$/.test(base.protocol))
				continue;
			const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}/models`;
			const known = servers.findIndex((server) => server.id === name);
			const server: LocalServer = { id: name, name, url, api: "openai" };
			if (known >= 0)
				servers[known] = { ...server, name: servers[known]!.name };
			else servers.push(server);
		} catch {
			// A malformed address is ignored; the server is simply not probed.
		}
	}
	return servers;
}

export function localServerModels(
	api: LocalServer["api"],
	body: unknown,
): string[] {
	const list =
		api === "ollama"
			? (body as { models?: unknown })?.models
			: (body as { data?: unknown })?.data;
	if (!Array.isArray(list)) return [];
	const ids = list.flatMap((item) => {
		const id =
			api === "ollama"
				? ((item as { model?: unknown; name?: unknown })?.model ??
					(item as { name?: unknown })?.name)
				: (item as { id?: unknown })?.id;
		if (typeof id !== "string" || !id || /embed/i.test(id)) return [];
		if (api === "ollama") {
			const model = item as { remote_host?: unknown; remote_model?: unknown };
			if (
				model.remote_host ||
				model.remote_model ||
				/(?:[:-]cloud)(?::|$)/i.test(id)
			)
				return [];
		}
		return [id];
	});
	return [...new Set(ids)].slice(0, 100);
}

/**
 * The context each loaded model has, by model id, from the server's own
 * listing: LM Studio's `/api/v1/models` (`loaded_instances[].config.context_length`,
 * or `max_context_length` for a model it would load on demand) and Ollama's
 * `/api/ps` (`context_length`). An unloaded Ollama model, or a server without
 * the listing, has no entry.
 */
async function loadedContexts(
	server: LocalServer,
	fetchImpl: typeof fetch,
): Promise<Map<string, number>> {
	const contexts = new Map<string, number>();
	const base = new URL(server.url).origin;
	const path =
		server.id === "lmstudio"
			? "/api/v1/models"
			: server.id === "ollama"
				? "/api/ps"
				: undefined;
	if (!path) return contexts;
	try {
		const response = await fetchImpl(`${base}${path}`, {
			signal: AbortSignal.timeout(1500),
		});
		if (!response.ok) return contexts;
		const body = (await response.json()) as { models?: unknown };
		for (const item of Array.isArray(body.models) ? body.models : []) {
			const entry = item as {
				key?: unknown;
				model?: unknown;
				name?: unknown;
				context_length?: unknown;
				max_context_length?: unknown;
				loaded_instances?: {
					id?: unknown;
					config?: { context_length?: unknown };
				}[];
			};
			if (server.id === "ollama") {
				const id = entry.model ?? entry.name;
				if (typeof id === "string" && typeof entry.context_length === "number")
					contexts.set(id, entry.context_length);
				continue;
			}
			for (const instance of entry.loaded_instances ?? []) {
				const length = instance.config?.context_length;
				const id = instance.id ?? entry.key;
				if (typeof id === "string" && typeof length === "number" && length > 0)
					contexts.set(id, Math.max(length, contexts.get(id) ?? 0));
			}
			// LM Studio loads an unloaded model on its first request, never with
			// more context than the model supports.
			const max = entry.max_context_length;
			if (
				!entry.loaded_instances?.length &&
				typeof entry.key === "string" &&
				typeof max === "number" &&
				max > 0 &&
				!contexts.has(entry.key)
			)
				contexts.set(entry.key, max);
		}
	} catch {
		// Without a reading, the model is routed as before.
	}
	return contexts;
}

/**
 * The local model servers answering on this machine, as runner provider
 * readings. A server that is not running is left out, so a machine without
 * one shows nothing. Provider ids sit under `opencode/` so Clef routes to them
 * like any other OpenCode namespace.
 */
export async function discoverLocalModelServers(
	env: NodeJS.ProcessEnv = process.env,
	fetchImpl: typeof fetch = fetch,
): Promise<ReportedProviderStatus[]> {
	const found = await Promise.all(
		configuredLocalServers(env).map(async (server) => {
			try {
				const response = await fetchImpl(server.url, {
					signal: AbortSignal.timeout(1500),
				});
				if (!response.ok) return [];
				const models = localServerModels(server.api, await response.json());
				const contexts = await loadedContexts(server, fetchImpl);
				return [
					{
						id: `opencode/${server.id}`,
						kind: "local" as const,
						executor: "opencode",
						name: server.name,
						connected: true,
						status: "Running on this machine",
						models: models.map((id) => {
							const contextLength = contexts.get(id);
							return contextLength ? { id, contextLength } : { id };
						}),
					},
				];
			} catch {
				return [];
			}
		}),
	);
	return found.flat();
}
