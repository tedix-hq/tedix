import type { RunnerLog } from "./runner-log";
import { availableVersions, setUpgrades } from "./runner-model-upgrades";
import { type ServeOptions } from "./lane-serve-options";
import { configuredExecutor } from "@tedix/api-contract/schemas/runner-routing";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { saveComputerLimits } from "./computer-limits";
import { readDutyStatuses } from "./supervise-duty-status";
import {
	loadRoutingPolicy,
	parseRoutingPolicy,
	readRoutingPolicy,
	type LocalExecutor,
	type ExecutorAvailability,
	type RoutingPolicy,
} from "./lane-routing";
import {
	withDiscoveredDirectRoutes,
	withDiscoveredT3Routes,
	type NativeModelCatalog,
} from "./lane-route-pool";
import { type T3Status } from "./t3";
import {
	parseRunnerPolicyResult,
	type EffectiveRunnerPolicy,
} from "./runner-policy-client";
import { recordDispatcherRoutingRevision } from "./dispatcher-health-record";
import { type RunnerDeps } from "./runner-deps";

export class RunnerPlacement {
	policy: RoutingPolicy;
	private policyRaw?: string;
	organizationPolicy?: EffectiveRunnerPolicy;
	private organizationPolicyError?: string;
	private lastPolicyError?: string;

	constructor(
		private readonly directory: string,
		private readonly options: ServeOptions,
		private readonly log: RunnerLog["log"],
		private readonly loadPolicy: (available: string[]) => Promise<unknown>,
		private readonly deps: Pick<RunnerDeps, "modelCatalog">,
		private readonly availability: Record<LocalExecutor, ExecutorAvailability>,
		private readonly tediStatus: () => ExecutorAvailability,
	) {
		if (options.routingConfig) {
			const { raw, policy } = loadRoutingPolicy(options.routingConfig);
			this.policy = policy;
			this.policyRaw = raw;
			this.log(
				"placement-config-override",
				undefined,
				`Routing file: ${options.routingConfig}`,
			);
		} else {
			// lane-routing.json caches the last organization policy the dispatcher
			// applied, so a restart keeps routing while the policy is unreachable.
			this.policy = readRoutingPolicy(undefined);
			const cache = join(directory, "lane-routing.json");
			try {
				const raw = readFileSync(cache, "utf8");
				this.policy = parseRoutingPolicy(raw);
				this.log(
					"placement-cache-loaded",
					undefined,
					`Routing cached policy: ${cache}`,
				);
			} catch {}
		}
		if (options.tedi) this.policy.tedi = options.tedi;
	}
	updateProviders(providers: T3Status["providers"]) {
		this.t3Providers = providers;
		this.addDiscoveredRoutes();
	}
	private upgradesUntil = 0;
	private pendingCheck?: Promise<void>;
	// Only a successful supervisor read can stand in for a periodic poll.
	// Revision zero is inherited and may change without a revision bump.
	private supervisorRevision(env: NodeJS.ProcessEnv) {
		const scope = this.options.scope;
		const workspace = scope.indexOf("--workspace"),
			org = scope.indexOf("--organization");
		if (workspace < 0 || org < 0) return;
		try {
			const check = readDutyStatuses(env).find(
				(d) =>
					d.id === basename(this.directory) &&
					d.kind === "service" &&
					d.state === "running" &&
					d.workspace === scope[workspace + 1] &&
					d.organization === scope[org + 1],
			)?.policyCheck;
			if (check) {
				const age = Date.now() - Date.parse(check.checkedAt);
				if (age >= 0 && age < 40_000) return check.revision;
			}
		} catch {
			/* Missing or unreadable status requires a normal poll. */
		}
	}
	async checkPolicy(env: NodeJS.ProcessEnv, onlyChanges = false) {
		if (this.pendingCheck) return this.pendingCheck;
		const current = this.organizationPolicy;
		const revision = current && this.supervisorRevision(env);
		if (onlyChanges) {
			if (
				!current ||
				!revision ||
				revision <= current.revision ||
				this.organizationPolicyError
			)
				return;
		} else if (
			current &&
			revision === current.revision &&
			!this.organizationPolicyError &&
			// Automatic upgrade eligibility depends on live rates and outcomes.
			(this.options.routingConfig ||
				current.policy.modelUpgrades?.mode !== "automatic" ||
				!availableVersions(this.t3Providers).length)
		) {
			this.reload();
			return;
		}
		this.pendingCheck = this.refresh();
		try {
			await this.pendingCheck;
		} finally {
			this.pendingCheck = undefined;
		}
	}
	async refresh() {
		try {
			const current = parseRunnerPolicyResult(
				await this.loadPolicy(
					this.options.routingConfig ? [] : availableVersions(this.t3Providers),
				),
			);
			if (current) this.saveComputerLimits(current);
			const previous = this.organizationPolicy;
			const inherits = current?.revision === 0;
			if (
				current &&
				!(inherits && this.options.routingConfig) &&
				(!previous ||
					current.revision > previous.revision ||
					(inherits &&
						previous.revision === 0 &&
						JSON.stringify(current.policy.routing) !==
							JSON.stringify(previous.policy.routing)))
			) {
				this.organizationPolicy = current;
				this.policy = this.mergeOrganizationRouting(this.policy);
				this.writeRoutingCache();
				this.addDiscoveredRoutes();
				recordDispatcherRoutingRevision(this.directory, current.revision);
				const source = inherits
					? "inherited platform default"
					: `organization revision ${current.revision}`;
				const menu = inherits ? "local enrollment" : source;
				this.log(
					"runner-policy-reloaded",
					undefined,
					`Runner menu: ${menu}; routing: ${source} (cached ${this.routingCachePath()})`,
				);
			}
			if (
				current &&
				current.revision === this.organizationPolicy?.revision &&
				!this.options.routingConfig
			) {
				const upgrades = current.modelUpgrades ?? [];
				if (
					JSON.stringify(upgrades) !==
					JSON.stringify(previous?.modelUpgrades ?? [])
				)
					this.log("model-upgrades", undefined, JSON.stringify(upgrades));
				this.organizationPolicy.modelUpgrades = upgrades;
				this.upgradesUntil = Date.now() + 300_000;
				setUpgrades(
					this.policy,
					upgrades,
					availableVersions(this.t3Providers),
					this.upgradesUntil,
				);
			} else this.clearUpgrades();
			this.organizationPolicyError = undefined;
		} catch (error) {
			this.clearUpgrades();
			const detail = String(error);
			if (this.organizationPolicyError !== detail)
				this.log(
					"runner-policy-unavailable",
					undefined,
					`Keeping current routing policy: ${detail}`,
				);
			this.organizationPolicyError = detail;
		}
		this.reload();
	}

	/** Every process on this computer reads its limits from this copy. */
	private saveComputerLimits({ policy }: EffectiveRunnerPolicy) {
		const scope = this.options.scope;
		const workspace = scope.indexOf("--workspace"),
			org = scope.indexOf("--organization");
		if (workspace < 0 || org < 0) return;
		saveComputerLimits(
			{ workspace: scope[workspace + 1]!, organization: scope[org + 1]! },
			policy.computerLimits,
		);
	}

	private clearUpgrades() {
		this.upgradesUntil = 0;
		setUpgrades(this.policy, [], [], 0);
	}

	/** The routing file: an explicit --routing-config path or the lane's cache. */
	private routingCachePath() {
		return (
			this.options.routingConfig ?? join(this.directory, "lane-routing.json")
		);
	}

	/**
	 * A saved organization policy supplies shared routing and pricing while
	 * keeping machine-local executor definitions, budget files and local
	 * pricing overrides. An inherited policy applies only without an explicit
	 * routing file.
	 */
	private mergeOrganizationRouting(
		local: Pick<
			RoutingPolicy,
			| "executorDefinitions"
			| "budgetFiles"
			| "attemptPricing"
			| "startupCredits"
		>,
	): RoutingPolicy {
		const routing = this.organizationPolicy?.policy.routing;
		if (!routing) return local as RoutingPolicy;
		const attemptPricing = this.options.routingConfig
			? routing.attemptPricing || local.attemptPricing
				? { ...routing.attemptPricing, ...local.attemptPricing }
				: undefined
			: routing.attemptPricing;
		const startupCredits =
			this.options.routingConfig && local.startupCredits
				? { ...routing.startupCredits, ...local.startupCredits }
				: routing.startupCredits;
		return {
			...routing,
			executorDefinitions: local.executorDefinitions,
			budgetFiles: local.budgetFiles ?? {},
			...(attemptPricing ? { attemptPricing } : {}),
			...(startupCredits ? { startupCredits } : {}),
			tedi: this.options.tedi ?? routing.tedi,
		};
	}

	/** Persist the effective policy so a restart routes while offline. */
	private writeRoutingCache() {
		const path = this.routingCachePath();
		try {
			// A downgraded dispatcher must still be able to read this file.
			const {
				temporaryPaceLead: _temporaryPaceLead,
				personalUse: _personalUse,
				...cached
			} = this.policy;
			const raw = `${JSON.stringify(cached)}\n`;
			if (existsSync(path) && readFileSync(path, "utf8") === raw) return;
			const temporary = `${path}.tmp`;
			writeFileSync(temporary, raw, { mode: 0o600 });
			renameSync(temporary, path);
			if (path === this.options.routingConfig) this.policyRaw = raw;
			this.log(
				"runner-policy-cached",
				undefined,
				`Routing policy cached at ${path}`,
			);
		} catch (error) {
			this.log(
				"runner-policy-cache-failed",
				undefined,
				`Could not cache routing policy at ${path}: ${String(error)}`,
			);
		}
	}

	/**
	 * Reload the configured routing file before new dispatch decisions.
	 * Partial, unreadable, or schema-invalid writes keep the last valid policy
	 * so active work and subsequent admissions are not disrupted.
	 */
	reload(): RoutingPolicy {
		const path = this.options.routingConfig;
		if (!path) return this.policy;
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch (error) {
			const detail = `Could not read routing config ${path}; keeping last valid configuration (${String(error)})`;
			if (this.lastPolicyError !== detail) {
				this.lastPolicyError = detail;
				this.log("placement-config-invalid", undefined, detail);
			}
			return this.policy;
		}
		if (raw === this.policyRaw) {
			this.lastPolicyError = undefined;
			return this.policy;
		}
		try {
			const file = parseRoutingPolicy(raw);
			// The file is a cache of the organization policy plus machine-local
			// executor definitions; organization routing fields stay governed.
			const next = this.mergeOrganizationRouting(file);
			if (this.options.tedi) next.tedi = this.options.tedi;
			for (const id of Object.keys(this.policy.executorDefinitions ?? {})) {
				const previous = configuredExecutor(this.policy, id);
				const current = configuredExecutor(next, id);
				if (previous?.command[0] !== current?.command[0])
					delete this.availability[id as LocalExecutor];
			}
			this.policy = next;
			this.addDiscoveredRoutes();
			this.policyRaw = raw;
			this.lastPolicyError = undefined;
			this.availability.tedi = this.tediStatus();
			this.log(
				"placement-config-reloaded",
				undefined,
				`Reloaded routing policy from ${path}`,
			);
		} catch (error) {
			const detail = `Invalid routing config ${path}; keeping last valid configuration (${String(error)})`;
			if (this.lastPolicyError !== detail) {
				this.lastPolicyError = detail;
				this.log("placement-config-invalid", undefined, detail);
			}
		}
		return this.policy;
	}
	/**
	 * Offer each configured model through every provider a harness can run
	 * it on now: the T3 runner’s provider instances and each direct
	 * harness's own model list. Recomputed from the configured policy on each
	 * probe, so a provider that disappears stops being offered.
	 */
	private addDiscoveredRoutes() {
		const base =
			this.discoveredRoutes && this.policy === this.discoveredRoutes.to
				? this.discoveredRoutes.from
				: this.policy;
		let to = this.t3Providers
			? withDiscoveredT3Routes(base, this.t3Providers)
			: base;
		for (const [executor, { catalog }] of this.modelCatalogs)
			if (catalog) to = withDiscoveredDirectRoutes(to, executor, catalog);
		const counts = (policy: RoutingPolicy) => {
			const count: Record<string, number> = {};
			for (const rule of policy.rules)
				for (const route of rule.routes)
					count[route.executor] = (count[route.executor] ?? 0) + 1;
			for (const [executor, tool] of Object.entries(policy.tools ?? {}))
				count[executor] = (count[executor] ?? 0) + (tool?.menu?.length ?? 0);
			return count;
		};
		const before = counts(base);
		const added = Object.entries(counts(to))
			.map(([executor, count]) => [executor, count - (before[executor] ?? 0)])
			.filter(([, count]) => count)
			.map(([executor, count]) => `${count} ${executor}`)
			.join(", ");
		if (added !== (this.discoveredRoutes?.added ?? ""))
			this.log(
				"routes-discovered",
				undefined,
				added
					? `Offering discovered routes and menu choices through other providers: ${added}`
					: "No other provider serves a configured model",
			);
		this.policy = to;
		setUpgrades(
			to,
			this.organizationPolicy?.modelUpgrades ?? [],
			availableVersions(this.t3Providers),
			this.upgradesUntil,
		);
		this.discoveredRoutes = { from: base, to, added };
	}
	private discoveredRoutes?: {
		from: RoutingPolicy;
		to: RoutingPolicy;
		added: string;
	};
	private t3Providers?: T3Status["providers"];
	private modelCatalogs = new Map<
		LocalExecutor,
		{ at: number; catalog?: NativeModelCatalog }
	>();
	/** Read a direct harness's model list at most every five minutes. */
	async readModelCatalog(executor: LocalExecutor) {
		const cached = this.modelCatalogs.get(executor);
		if (cached && Date.now() - cached.at < 5 * 60_000) return;
		const catalog = await this.deps
			.modelCatalog(executor)
			.catch(() => undefined);
		// A failed read keeps the last list instead of withdrawing its routes.
		this.modelCatalogs.set(executor, {
			at: Date.now(),
			catalog: catalog ?? cached?.catalog,
		});
		this.addDiscoveredRoutes();
	}
}
