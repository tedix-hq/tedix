import { agentTraits } from "./agent-traits";
import { LANE_PROMPT_CONTEXT_TOKENS } from "./local-model-servers";

/**
 * Model servers that run on one machine, by provider key ("opencode/lmstudio"):
 * whether the organization switched each on, and the models it is serving on
 * this machine now (none when it is not running here).
 */
export type LocalModelServers = ReadonlyMap<
	string,
	{
		enabled: boolean;
		models: readonly string[];
		/** Context in tokens, by model id, where the server reported it: the loaded context, or the most an unloaded model can load with. */
		contexts?: ReadonlyMap<string, number>;
	}
>;

/**
 * A hosted OpenCode model ("opencode/lmstudio/qwen3") and a direct OpenCode
 * model ("lmstudio/qwen3") both name the server as their namespace.
 */
export function localModelServer(
	executor: string,
	model: string | undefined,
	servers: LocalModelServers | undefined,
) {
	if (!servers?.size || !model) return undefined;
	const traits = agentTraits(executor);
	const instance = traits.hostedMultiProvider
		? model.slice(0, Math.max(0, model.indexOf("/")))
		: traits.providerFromModelPrefix
			? executor
			: "";
	const rest = traits.hostedMultiProvider
		? model.slice(instance.length + 1)
		: model;
	const slash = rest.indexOf("/");
	if (!instance || slash <= 0) return undefined;
	const key = `${instance}/${rest.slice(0, slash)}`;
	const server = servers.get(key);
	return server && { key, server, id: rest.slice(slash + 1) };
}

export function localModelGap({
	key,
	server,
	id,
}: NonNullable<ReturnType<typeof localModelServer>>): string | undefined {
	if (!server.enabled)
		return `${key}: this local model server is switched off for the organization`;
	if (!server.models.includes(id))
		return `${key}: ${id} is not running on this machine`;
	const context = server.contexts?.get(id);
	return context !== undefined && context < LANE_PROMPT_CONTEXT_TOKENS
		? `${key}/${id}: its context of ${context.toLocaleString("en-US")} tokens is too small for the lane prompt (needs ${LANE_PROMPT_CONTEXT_TOKENS.toLocaleString("en-US")}); load it with a larger context or use a larger model`
		: undefined;
}

export function offersLocalModel(
	executor: string,
	model: string | undefined,
	servers: LocalModelServers,
): boolean {
	const local = localModelServer(executor, model, servers);
	return local !== undefined && !localModelGap(local);
}

/**
 * The T3 route for a pin naming a local model server's model, with
 * or without its OpenCode instance ("lmstudio/qwen3" is
 * "opencode/lmstudio/qwen3"), or undefined for any other model.
 */
export function pinnedLocalModel(
	model: string,
	servers: LocalModelServers | undefined,
): string | undefined {
	for (const key of servers?.keys() ?? []) {
		if (model.startsWith(`${key}/`)) return model;
		const slash = key.indexOf("/");
		if (model.startsWith(`${key.slice(slash + 1)}/`))
			return `${key.slice(0, slash)}/${model}`;
	}
	return undefined;
}
