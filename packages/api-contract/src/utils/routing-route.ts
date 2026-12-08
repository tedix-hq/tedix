/**
 * One route split into the harness that runs it, the provider that serves
 * the model, and the model itself. Thread-host "opencode/azure/gpt-6.2" is
 * harness "thread-host/opencode", provider "azure", model "gpt-6.2".
 */
export interface RouteIdentity {
	harness: string;
	provider: string | null;
	model: string | null;
}

/** Providers fixed by a direct harness. */
const HARNESS_PROVIDER: Record<string, string> = {
	codex: "openai",
	"claude-code": "anthropic",
	devin: "devin",
	antigravity: "google",
	cursor: "cursor",
	tedi: "tedix",
};

/**
 * Default thread-host provider instances: the provider they always use, or
 * null when their models carry the provider as a namespace ("azure/gpt-6.2").
 */
const THREAD_HOST_INSTANCE_PROVIDER: Record<string, string | null> = {
	codex: "openai",
	claudeAgent: "anthropic",
	cursor: "cursor",
	opencode: null,
};

/**
 * The quota and failure bucket of one thread-host route: its provider
 * instance, plus the model's own provider namespace when it has one.
 * OpenCode "azure/gpt-6.2" is "opencode/azure"; Codex "gpt-6.2" is "codex".
 */
export function threadHostProviderKey(instance: string, model: string) {
	const slash = model.indexOf("/");
	return slash > 0 && slash < model.length - 1
		? `${instance}/${model.slice(0, slash)}`
		: instance;
}

/** The last path segment of a model id: "openrouter/openai/gpt-6.2" is "gpt-6.2". */
export function routeModelName(model: string) {
	return model.slice(model.lastIndexOf("/") + 1) || model;
}

/**
 * Which thread-host instances name models with a provider namespace, from
 * the defaults and the offered "instance/model" routes.
 */
export function threadHostInstances(
	routes: readonly { tool: string | null; model: string | null }[],
) {
	const namespaced = new Map<string, boolean>(
		Object.entries(THREAD_HOST_INSTANCE_PROVIDER).map(([id, provider]) => [
			id,
			provider === null,
		]),
	);
	for (const route of routes) {
		if (route.tool !== "thread-host" || !route.model) continue;
		const slash = route.model.indexOf("/");
		if (slash > 0 && slash < route.model.length - 1)
			namespaced.set(
				route.model.slice(0, slash),
				route.model.includes("/", slash + 1),
			);
	}
	return namespaced;
}

/**
 * Split a route into harness, provider and model.
 *
 * `provider` is the runner's provider key ("opencode/azure", "codex") when
 * known. Without one, a thread-host model drops its instance prefix only
 * when the rest has that instance's model shape, because Attempts usually
 * record the model the provider reports ("azure/gpt-6.2") without the
 * instance. The harness then stays "thread-host".
 */
export function routeIdentity(
	route: {
		tool: string | null;
		model: string | null;
		provider?: string | null;
	},
	instances: ReadonlyMap<string, boolean> = threadHostInstances([]),
): RouteIdentity {
	const tool = route.tool ?? "unknown";
	const model = route.model;
	if (tool !== "thread-host") {
		const slash = model?.indexOf("/") ?? -1;
		return {
			harness: tool,
			provider:
				(model && slash > 0 ? model.slice(0, slash) : null) ??
				HARNESS_PROVIDER[tool] ??
				null,
			model: model ? routeModelName(model) : null,
		};
	}
	const instanceHint = route.provider?.split("/", 1)[0];
	if (!model)
		return {
			harness: instanceHint ? `thread-host/${instanceHint}` : tool,
			provider: route.provider?.includes("/")
				? route.provider.slice(route.provider.indexOf("/") + 1)
				: instanceHint
					? (THREAD_HOST_INSTANCE_PROVIDER[instanceHint] ?? instanceHint)
					: null,
			model: null,
		};
	let instance: string | null = null;
	let slug = model;
	const slash = model.indexOf("/");
	if (slash > 0 && slash < model.length - 1) {
		const head = model.slice(0, slash);
		const rest = model.slice(slash + 1);
		if (
			instanceHint
				? head === instanceHint
				: instances.get(head) === rest.includes("/")
		) {
			instance = head;
			slug = rest;
		}
	}
	instance ??= instanceHint ?? null;
	const namespace = slug.indexOf("/");
	return {
		harness: instance ? `thread-host/${instance}` : tool,
		provider:
			namespace > 0
				? slug.slice(0, namespace)
				: instance
					? (THREAD_HOST_INSTANCE_PROVIDER[instance] ?? instance)
					: null,
		model: routeModelName(slug),
	};
}

/** "thread-host/opencode via azure: gpt-6.2" */
export function describeRoute(identity: RouteIdentity) {
	return `${identity.harness}${identity.provider ? ` via ${identity.provider}` : ""}${identity.model ? `: ${identity.model}` : ""}`;
}
