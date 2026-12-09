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

const ROUTE_LINE_MAX = 120;
const STALE_NOTE =
	/\b(until|renews?|plan|quota|allowance|\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}|\d{4}-\d{2}-\d{2}|prefer)\b/i;

/**
 * What each thread-host model family is good at. Thread-host routes share one
 * tool, so the tool's strengths text cannot tell them apart; the route's own
 * model and effort decide its line. The first matching entry wins. Bedrock
 * ids put a region and vendor before the family ("us.anthropic.claude-opus-5-5").
 */
const THREAD_HOST_MODEL_FIT: { matches: RegExp; fit: string }[] = [
	{
		matches: /(^|[/.])claude-opus/,
		fit: "hard or risky changes across several areas, design-heavy work, tricky debugging",
	},
	{
		matches: /(^|[/.])claude-sonnet/,
		fit: "general coding in one or two areas, tests, API handlers and screens",
	},
	{
		matches: /(^|[/.])claude-haiku/,
		fit: "small edits, wording, docs and simple read-only checks",
	},
	{
		matches: /(^|[/.])claude-fable/,
		fit: "large, long-running changes that need deep reasoning across the codebase",
	},
	{
		matches: /(^|\/)azure\/gpt-6\.2-sol$/,
		fit: "bounded fixes and general coding on Azure credits",
	},
	{
		matches: /(^|\/)azure\/(gpt-6\.2-astra|gpt-6-luna)$/,
		fit: "quick, small, low-risk edits and checks on Azure credits",
	},
];

/**
 * One short, current "use when" line for a route: harness, model, effort and
 * what it is good at. Thread-host routes use their model family's line, or
 * "general coding" for an unknown model. Other routes keep the first plain
 * clause of the tool's strengths, dropping dated or plan-status sentences.
 * An owner override wins.
 */
export function describeOfferedRoute(
	route: { tool: string; model: string | null; effort: string | null },
	strengths: string,
	override?: string,
): string {
	if (override) return override;
	const head = [
		route.tool,
		route.model && routeModelName(route.model),
		route.effort,
	]
		.filter(Boolean)
		.join(" ");
	const gist =
		route.tool === "thread-host"
			? (THREAD_HOST_MODEL_FIT.find(({ matches }) =>
					matches.test(route.model ?? ""),
				)?.fit ?? "general coding")
			: strengths
					.replace(/\s+/g, " ")
					.split(/(?<=[.!?;])\s+/)
					.map((part) => part.trim().replace(/[.!?;]+$/, ""))
					.find((part) => part && !STALE_NOTE.test(part));
	const line = gist ? `${head}, ${gist}` : head;
	return line.length > ROUTE_LINE_MAX
		? `${line.slice(0, ROUTE_LINE_MAX - 1).trimEnd()}…`
		: line;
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
 * Split a route into harness, provider and model.
 *
 * `provider` is the runner's provider key ("opencode/azure", "codex") when
 * known. Without one, a recorded thread-host model drops a default
 * instance's prefix only when the rest has that instance's model shape,
 * because Attempts usually record the model the provider reports
 * ("azure/gpt-6.2") without the instance. Any other prefix stays the
 * provider, so a recorded model resolves the same way whatever the current
 * menu offers. The harness then stays "thread-host".
 */
export function routeIdentity(route: {
	tool: string | null;
	model: string | null;
	provider?: string | null;
}): RouteIdentity {
	const tool = route.tool ?? "unknown";
	const model = route.model;
	if (tool !== "thread-host") {
		const slash = model?.indexOf("/") ?? -1;
		// A direct harness's provider key is the provider ("azure" for OpenCode).
		return {
			harness: tool,
			provider:
				(model && slash > 0 ? model.slice(0, slash) : null) ??
				route.provider ??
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
		const defaultProvider = THREAD_HOST_INSTANCE_PROVIDER[head];
		if (
			instanceHint
				? head === instanceHint
				: defaultProvider !== undefined &&
					(defaultProvider === null) === rest.includes("/")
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

/**
 * Split an offered route. Thread-host menu routes always name their provider
 * instance first ("codex-team/gpt-6.2"), so a missing provider key comes
 * from that prefix.
 */
export function offeredRouteIdentity(route: {
	tool: string | null;
	model: string | null;
	provider?: string | null;
}): RouteIdentity {
	const slash = route.model?.indexOf("/") ?? -1;
	return routeIdentity(
		route.tool === "thread-host" && !route.provider && slash > 0
			? { ...route, provider: route.model!.slice(0, slash) }
			: route,
	);
}

/**
 * Whether a model recorded by a thread-host Attempt can be this offered
 * thread-host route. Attempts record the menu route
 * ("opencode-team/azure/gpt-6.2"), the model the provider reports without
 * the instance ("azure/gpt-6.2"), or a bare model ("gpt-6.2"). Match the
 * recorded provider key when present, then compare the model shape so
 * older Attempts without a key still resolve independently of the menu.
 */
export function threadHostRouteRecorded(
	offered: { model: string; provider?: string | null },
	recordedModel: string,
	recordedProvider?: string | null,
) {
	if (routeModelName(recordedModel) !== routeModelName(offered.model))
		return false;
	const slash = offered.model.indexOf("/");
	const instance =
		offered.provider?.split("/", 1)[0] ||
		(slash > 0 ? offered.model.slice(0, slash) : "");
	const slug =
		instance && offered.model.startsWith(`${instance}/`)
			? offered.model.slice(instance.length + 1)
			: offered.model;
	// Without capacity data the chooser may pass just the menu's instance.
	const offeredProvider = offered.provider?.includes("/")
		? offered.provider
		: instance && threadHostProviderKey(instance, slug);
	if (recordedProvider && offeredProvider !== recordedProvider) return false;
	const namespace = slug.slice(0, Math.max(0, slug.lastIndexOf("/")));
	const recorded = recordedModel.slice(
		0,
		Math.max(0, recordedModel.lastIndexOf("/")),
	);
	return (
		recorded === "" ||
		recorded === namespace ||
		recorded === [instance, namespace].filter(Boolean).join("/")
	);
}

/** "thread-host/opencode via azure: gpt-6.2" */
export function describeRoute(identity: RouteIdentity) {
	return `${identity.harness}${identity.provider ? ` via ${identity.provider}` : ""}${identity.model ? `: ${identity.model}` : ""}`;
}
