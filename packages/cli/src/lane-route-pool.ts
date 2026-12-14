import {
	routeModelName,
	t3ProviderKey,
} from "@tedix/api-contract/utils/routing-route";
import {
	parseT3Model,
	RUNNER_MENU_MAX_CHOICES,
	routingTierSchema,
	runnerChoiceEffort,
	type LocalExecutor,
	type RunnerModelChoice,
	type RoutingPolicy,
	type RoutingTier,
} from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import type { T3Status } from "./t3";

export interface RoutingWork {
	tags?: string[];
	size?: string;
	risk?: string;
	complexity?: string;
	priority?: string;
	deadline?: string;
	capabilities?: string[];
	requiredCapabilities?: readonly string[];
	excludedExecutors?: readonly string[];
	machine?: string;
	/** This host's linked device, while the owner has machine writes enabled. */
	linkedDesktopId?: string;
	requiresRepository?: boolean;
	requiresBrowser?: boolean;
	/** A person kept this Work on its assigned tool; it never falls through. */
	keepsTool?: boolean;
}

export function taskDifficulty(work: RoutingWork): RoutingTier {
	if (
		work.risk === "high" ||
		work.risk === "critical" ||
		work.size === "large" ||
		["hard", "complex", "high"].includes(work.complexity ?? "") ||
		work.tags?.some((tag) =>
			[
				"security",
				"migration",
				"migrations",
				"data-loss",
				"multi-area",
			].includes(tag),
		)
	)
		return "hard";
	if (
		["mechanical", "simple", "routine"].includes(work.complexity ?? "") ||
		work.size === "small" ||
		work.tags?.some((tag) =>
			["mechanical", "formatting", "docs", "wording", "triage"].includes(tag),
		)
	)
		return "mechanical";
	return "general";
}

/** The first rule a task matches; the last rule takes everything else. */
export function ruleFor(
	work: RoutingWork,
	policy: RoutingPolicy,
	now = Date.now(),
) {
	return (
		policy.rules.find(
			(row) =>
				(row.complexities === undefined ||
					row.complexities.includes(work.complexity ?? "")) &&
				(row.priorities === undefined ||
					row.priorities.includes(work.priority ?? "")) &&
				(row.dueWithinMinutes === undefined ||
					Date.parse(work.deadline ?? "") <=
						now + row.dueWithinMinutes * 60_000) &&
				(row.tags.some((tag) => work.tags?.includes(tag)) ||
					row.sizes.includes(work.size ?? "") ||
					row.risks.includes(work.risk ?? "") ||
					(!row.tags.length &&
						!row.sizes.length &&
						!row.risks.length &&
						(row.complexities || row.priorities || row.dueWithinMinutes))),
		) ?? policy.rules[policy.rules.length - 1]!
	);
}

type PolicyRoute = RoutingPolicy["rules"][number]["routes"][number];

/** One configured route's settings, ignoring which rule lists it. */
export function routeKey(route: PolicyRoute) {
	return JSON.stringify([
		route.executor,
		route.model ?? null,
		route.tier ?? null,
		route.effort ?? null,
		route.options ?? null,
	]);
}

/**
 * Which routes the runner offers Clef. `rules` offers only the first matching
 * rule's routes; `all` offers every configured route; `shadow` (the default)
 * runs on `rules` and records what Clef would pick from `all`.
 */
export function routeOffer(policy: Pick<RoutingPolicy, "routeOffer">) {
	return policy.routeOffer ?? "shadow";
}

/**
 * Every configured route, so tags, size and risk do not limit which routes
 * Work can use. The Work's own rule comes first: for a route several rules
 * list, that rule's copy and its limits apply, and the result keeps its name.
 */
export function routePool(
	work: RoutingWork,
	policy: RoutingPolicy,
	now = Date.now(),
): RoutingPolicy["rules"][number] {
	const rule = ruleFor(work, policy, now);
	const seen = new Set<string>();
	const routes = [rule, ...policy.rules.filter((row) => row !== rule)]
		.flatMap((row) => row.routes)
		.filter((route) => {
			const key = routeKey(route);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	return { ...rule, routes };
}

/**
 * Add the routes the T3 runner can serve now for each configured model
 * through another provider, read from its own provider instances: the same
 * model name served by another provider inside an instance (OpenCode
 * "azure/gpt-6.2" and "openrouter/gpt-6.2") or by another instance of the
 * same kind. Each copy keeps the configured tier, effort and limits, so the
 * Work it may take is unchanged; Clef then weighs each provider's quota and
 * record. A configured unit cost belongs to its provider and is not copied.
 */
export function withDiscoveredT3Routes(
	policy: RoutingPolicy,
	providers: T3Status["providers"],
): RoutingPolicy {
	const ready = providers.filter(
		(provider) => provider.available && provider.models?.length,
	);
	if (!ready.length) return policy;
	const kindOf = new Map(
		providers.map((provider) => [provider.id, provider.driver ?? provider.id]),
	);
	const alternatives = (model: string | undefined): string[] => {
		let selected: ReturnType<typeof parseT3Model>;
		try {
			selected = parseT3Model(model);
		} catch {
			return [];
		}
		const kind = kindOf.get(selected.provider);
		if (!kind) return [];
		const name = routeModelName(selected.model);
		return ready
			.filter((provider) => (provider.driver ?? provider.id) === kind)
			.flatMap((provider) =>
				provider.models!.flatMap((row) =>
					routeModelName(row.id) === name && !/\s/.test(row.id)
						? [`${provider.id}/${row.id}`]
						: [],
				),
			)
			.filter((candidate) => candidate !== model);
	};
	let changed = false;
	const rules = policy.rules.map((rule) => {
		const seen = new Set(rule.routes.map(routeKey));
		const routes = rule.routes.flatMap((route) => {
			if (!agentTraits(route.executor).hostedMultiProvider) return [route];
			const copies = alternatives(route.model).flatMap((model) => {
				const copy = { ...route, model };
				const key = routeKey(copy);
				if (seen.has(key)) return [];
				seen.add(key);
				return [copy];
			});
			return [route, ...copies];
		});
		if (routes.length === rule.routes.length) return rule;
		changed = true;
		return { ...rule, routes };
	});
	const tool = policy.tools?.["t3"];
	let menu = tool?.menu;
	if (menu) {
		const choiceKey = (choice: RunnerModelChoice) =>
			JSON.stringify([
				choice.model,
				runnerChoiceEffort(choice) ?? null,
				choice.difficulty ?? null,
			]);
		const seen = new Set(menu.map(choiceKey));
		const added: RunnerModelChoice[] = [];
		for (const choice of menu) {
			for (const model of alternatives(choice.model)) {
				const { unitCost: _ownPrice, ...copy } = { ...choice, model };
				const key = choiceKey(copy);
				if (seen.has(key)) continue;
				seen.add(key);
				added.push(copy);
			}
		}
		if (added.length) {
			changed = true;
			menu = [...menu, ...added].slice(
				0,
				Math.max(menu.length, RUNNER_MENU_MAX_CHOICES),
			);
		}
	}
	if (!changed) return policy;
	return {
		...policy,
		rules,
		...(tool && menu !== tool.menu
			? { tools: { ...policy.tools, t3: { ...tool, menu } } }
			: {}),
	};
}

/** A direct harness's own model list, grouped by the provider serving each model. */
export type NativeModelCatalog = ReadonlyArray<{
	provider: string;
	models: readonly string[];
}>;

/**
 * Add the routes a direct harness can run now, read from its own model
 * catalog (OpenCode's configured providers, Devin's models). In each rule
 * that already lists the harness, every model the rule configures on any
 * harness is also offered through each catalog provider serving that model
 * name, at the configured tier. The copy keeps the harness's own route in
 * that rule for effort, permission, limits and capabilities, so it launches
 * with settings that harness accepts. A harness with an owner menu offers
 * only that menu, so there each menu choice is offered through the
 * harness's other providers instead.
 */
export function withDiscoveredDirectRoutes(
	policy: RoutingPolicy,
	executor: LocalExecutor,
	catalog: NativeModelCatalog,
): RoutingPolicy {
	const traits = agentTraits(executor);
	// A policy `opencodeModel` pin keeps the harness on that one model.
	if (traits.providerPrefixedModel && policy.opencodeModel) return policy;
	const served = new Map<string, string[]>();
	for (const { provider, models } of catalog)
		for (const id of models) {
			if (!id || /\s/.test(id) || /\s|\//.test(provider)) continue;
			const name = routeModelName(id).toLowerCase();
			const model = traits.providerPrefixedModel ? `${provider}/${id}` : id;
			served.set(name, [...(served.get(name) ?? []), model]);
		}
	if (!served.size) return policy;
	const alternatives = (model: string | undefined) =>
		model
			? (served.get(routeModelName(model).toLowerCase()) ?? []).filter(
					(candidate) => candidate !== model,
				)
			: [];
	const tool = policy.tools?.[executor];
	let changed = false;
	const rules = policy.rules.map((rule) => {
		const own = rule.routes.filter((route) => route.executor === executor);
		if (!own.length) return rule;
		const seen = new Set(
			own.map((route) => JSON.stringify([route.model ?? null, route.tier])),
		);
		const added: PolicyRoute[] = [];
		// Another harness's model is offered through rules only, so not where
		// a menu decides what this harness runs.
		for (const source of tool?.menu ? own : rule.routes) {
			const template = source.executor === executor ? source : own[0]!;
			for (const model of alternatives(source.model)) {
				const key = JSON.stringify([model, source.tier]);
				if (seen.has(key)) continue;
				seen.add(key);
				const { tier: _tier, ...settings } = template;
				added.push({
					...settings,
					model,
					...(source.tier ? { tier: source.tier } : {}),
				});
			}
		}
		if (!added.length) return rule;
		changed = true;
		return { ...rule, routes: [...rule.routes, ...added] };
	});
	let menu = tool?.menu;
	if (menu) {
		const choiceKey = (choice: RunnerModelChoice) =>
			JSON.stringify([
				choice.model,
				runnerChoiceEffort(choice) ?? null,
				choice.difficulty ?? null,
			]);
		const seen = new Set(menu.map(choiceKey));
		const added: RunnerModelChoice[] = [];
		for (const choice of menu)
			for (const model of alternatives(choice.model)) {
				const { unitCost: _ownPrice, ...copy } = { ...choice, model };
				const key = choiceKey(copy);
				if (seen.has(key)) continue;
				seen.add(key);
				added.push(copy);
			}
		if (added.length) {
			changed = true;
			menu = [...menu, ...added].slice(
				0,
				Math.max(menu.length, RUNNER_MENU_MAX_CHOICES),
			);
		}
	}
	if (!changed) return policy;
	return {
		...policy,
		rules,
		...(tool && menu !== tool.menu
			? { tools: { ...policy.tools, [executor]: { ...tool, menu } } }
			: {}),
	};
}

export interface StatedReset {
	/** The time the tool's own limit message names, if any. */
	at: number | undefined;
	/**
	 * A date-bearing statement — a full date, epoch or ISO time — names an
	 * exact reset. A bare clock time ("resets 9pm") guesses at the day, so
	 * a single failure does not wait on it past the next window.
	 */
	exact: boolean;
}

/**
 * When a tool says it works again, read from its own limit message, as a
 * time. Codex: "try again at Nov 23rd, 2026 12:18 AM". Claude Code: "usage
 * limit reached|1732321080" or "resets 9pm" / "resets at 3:30 AM". Any tool:
 * "resets at <ISO time>". Clock times are this Mac's local time; a time
 * already past today means tomorrow.
 */
export function statedReset(message: string, now = Date.now()): StatedReset {
	const codex = message.match(
		/try again (?:at|after) ([A-Z][a-z]{2,8} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}:\d{2}(?: ?[AP]M)?)/,
	);
	if (codex) {
		const at = Date.parse(`${codex[1]}, ${codex[2]} ${codex[3]}`);
		if (Number.isFinite(at)) return { at, exact: true };
	}
	const epoch = message.match(/limit reached\|(\d{10})\b/i);
	if (epoch) return { at: Number(epoch[1]) * 1000, exact: true };
	const iso = message.match(
		/\bresets?(?: at)? (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i,
	);
	if (iso && Number.isFinite(Date.parse(iso[1]!)))
		return { at: Date.parse(iso[1]!), exact: true };
	const clock = message.match(
		/\bresets?(?: at)? (\d{1,2})(?::(\d{2}))? ?([ap])\.?m\b/i,
	);
	if (clock) {
		const hour =
			(Number(clock[1]) % 12) + (clock[3]!.toLowerCase() === "p" ? 12 : 0);
		const at = new Date(now);
		at.setHours(hour, Number(clock[2] ?? 0), 0, 0);
		if (at.getTime() <= now) at.setDate(at.getDate() + 1);
		return { at: at.getTime(), exact: false };
	}
	return { at: undefined, exact: false };
}

export const routingTiers = routingTierSchema.options;

export function nextRoutingTier(tier: RoutingTier): RoutingTier {
	return routingTiers[routingTiers.indexOf(tier) + 1] ?? "hard";
}

/** The provider key of a t3 route, such as "opencode/azure". */
export function t3RouteProvider(model: string | undefined) {
	const selected = parseT3Model(model);
	return t3ProviderKey(selected.provider, selected.model);
}
