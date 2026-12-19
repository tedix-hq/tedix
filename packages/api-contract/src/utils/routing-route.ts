import type { RunnerProviders } from "../schemas/runner-policy";
import { providerFor, routeGoodAt } from "./runner-provider-resolution";

/**
 * One route split into the harness that runs it, the provider that serves
 * the model, and the model itself. T3 route "opencode/azure/gpt-6.2" is
 * harness "t3/opencode", provider "azure", model "gpt-6.2".
 */
export interface RouteIdentity {
	harness: string;
	provider: string | null;
	model: string | null;
}

/**
 * What a pick counts toward for the share limit: the vendor's model, the
 * same on every harness and provider (Bedrock and Claude Agent Sonnet are
 * one model), or the tool when the route leaves the model to it.
 */
export function routeShareKey(route: { tool: string; model: string | null }) {
	return route.model
		? `model:${vendorModelName(route.model.toLowerCase())}`
		: `tool:${route.tool}`;
}

const ROUTE_LINE_MAX = 120;
const STALE_NOTE =
	/\b(until|renews?|plan|quota|allowance|\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}|\d{4}-\d{2}-\d{2}|prefer)\b/i;

/**
 * One short, current "use when" line for a route: harness, model, effort and
 * what it is good at. T3 routes use the policy's model or family description, or
 * "general coding" for an unknown model. Other routes keep the first plain
 * clause of the tool's strengths, dropping dated or plan-status sentences.
 * An owner override wins.
 */
export function describeOfferedRoute(
	route: { tool: string; model: string | null; effort: string | null },
	strengths: string,
	providers: RunnerProviders,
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
		route.tool === "t3"
			? (routeGoodAt(providers, route) ?? "general coding")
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

/**
 * The provider name a default t3 instance always serves ("openai"
 * for "codex"), or null when its models carry the provider as a namespace
 * ("azure/gpt-6.2"). Undefined for an instance the policy does not list.
 */
function instanceProvider(providers: RunnerProviders, instance: string) {
	if (instance.includes("/")) return undefined;
	const provider = providers[instance];
	return provider && (provider.vendor ?? null);
}

/**
 * The quota and failure bucket of one t3 route: its provider
 * instance, plus the model's own provider namespace when it has one.
 * OpenCode "azure/gpt-6.2" is "opencode/azure"; Codex "gpt-6.2" is "codex".
 */
export function t3ProviderKey(instance: string, model: string) {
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
 * The vendor's own model name, the same on every provider: Bedrock
 * "us.anthropic.claude-opus-5-5" and Vertex "claude-opus-5-5@default" are
 * both "claude-opus-5-5".
 */
export function vendorModelName(model: string) {
	return routeModelName(model)
		.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, "")
		.replace(/@.*$/, "");
}

/**
 * Split a route into harness, provider and model.
 *
 * `provider` is the runner's provider key ("opencode/azure", "codex") when
 * known. Without one, a recorded t3 model drops a default
 * instance's prefix only when the rest has that instance's model shape,
 * because Attempts usually record the model the provider reports
 * ("azure/gpt-6.2") without the instance. Any other prefix stays the
 * provider, so a recorded model resolves the same way whatever the current
 * menu offers. The harness then stays "t3".
 */
export function routeIdentity(
	route: {
		tool: string | null;
		model: string | null;
		provider?: string | null;
	},
	providers: RunnerProviders,
): RouteIdentity {
	const tool = route.tool ?? "unknown";
	const model = route.model;
	if (tool !== "t3") {
		const slash = model?.indexOf("/") ?? -1;
		// A direct harness's provider key is the provider ("azure" for OpenCode).
		return {
			harness: tool,
			provider:
				(model && slash > 0 ? model.slice(0, slash) : null) ??
				route.provider ??
				providerFor(providers, tool)?.provider.vendor ??
				null,
			model: model ? routeModelName(model) : null,
		};
	}
	const instanceHint = route.provider?.split("/", 1)[0];
	if (!model)
		return {
			harness: instanceHint ? `t3/${instanceHint}` : tool,
			provider: route.provider?.includes("/")
				? route.provider.slice(route.provider.indexOf("/") + 1)
				: instanceHint
					? (instanceProvider(providers, instanceHint) ?? instanceHint)
					: null,
			model: null,
		};
	let instance: string | null = null;
	let slug = model;
	const slash = model.indexOf("/");
	if (slash > 0 && slash < model.length - 1) {
		const head = model.slice(0, slash);
		const rest = model.slice(slash + 1);
		const defaultProvider = instanceProvider(providers, head);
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
		harness: instance ? `t3/${instance}` : tool,
		provider:
			namespace > 0
				? slug.slice(0, namespace)
				: instance
					? (instanceProvider(providers, instance) ?? instance)
					: null,
		model: routeModelName(slug),
	};
}

/**
 * Split an offered route. T3 menu routes always name their provider
 * instance first ("codex-team/gpt-6.2"), so a missing provider key comes
 * from that prefix.
 */
export function offeredRouteIdentity(
	route: {
		tool: string | null;
		model: string | null;
		provider?: string | null;
	},
	providers: RunnerProviders,
): RouteIdentity {
	const slash = route.model?.indexOf("/") ?? -1;
	return routeIdentity(
		route.tool === "t3" && !route.provider && slash > 0
			? { ...route, provider: route.model!.slice(0, slash) }
			: route,
		providers,
	);
}

/**
 * Whether a model recorded by a t3 Attempt can be this offered
 * t3 route. Attempts record the menu route
 * ("opencode-team/azure/gpt-6.2"), the model the provider reports without
 * the instance ("azure/gpt-6.2"), or a bare model ("gpt-6.2"). Match the
 * recorded provider key when present, then compare the model shape so
 * older Attempts without a key still resolve independently of the menu.
 */
export function t3RouteRecorded(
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
		: instance && t3ProviderKey(instance, slug);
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

/** "t3/opencode via azure: gpt-6.2" */
export function describeRoute(identity: RouteIdentity) {
	return `${identity.harness}${identity.provider ? ` via ${identity.provider}` : ""}${identity.model ? `: ${identity.model}` : ""}`;
}
