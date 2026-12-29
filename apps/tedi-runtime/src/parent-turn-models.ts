import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import type { TediModelPolicyResponse } from "@tedix/api-contract/schemas/tedi";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import {
	buildCronBudgetSuppression,
	CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
	type CronBudgetSuppression,
	isMonthlyLimitPause,
	shouldSuppressCronForBudget,
} from "./cron-budget-control";
import { readTurnCredits } from "./billing-usage-client";
import {
	DEFAULT_TEDI_MODEL_POLICY,
	modelOverrideForSurface,
	type ModelPolicySurface,
	normalizeModelPolicy,
} from "./model-policy";
import { tediRuntimeServiceBindingHeaders } from "./platform-client-factory";
import { identityValue } from "./facet-turn-context";
import { type WorkflowDispatchContext } from "./workflow-start-watchdog";
import type { RuntimeParentTurnsHost } from "./runtime-parent-turns";

/**
 * Bound on {@link ensureModelPolicy}'s cold-DO `API_SERVICE.fetch` for the
 * per-role model policy — a single, should-be-fast internal RPC (not a
 * stream), so a fixed ceiling rather than an idle-reset timer. See the guard
 * comment at its call site for why this fetch needed its own timeout.
 */
const MODEL_POLICY_FETCH_TIMEOUT_MS = 20_000;

/**
 * How long a loaded model policy stays current. Nothing tells a running DO
 * that its profile changed, and a tedi that always has a turn queued never
 * restarts, so without a lifetime it kept the model it first read for weeks.
 */
const MODEL_POLICY_TTL_MS = 10 * 60_000;

export const parentTurnModels = {
	/**
	 * Whether scheduled turns are paused after a billing-policy denial. The
	 * marker is durable across hibernation and lapses after `BUDGET_PAUSE_MS`
	 * (`INACTIVE_ENTITLEMENT_PAUSE_MS` for an inactive subscription),
	 * or as soon as the credit check finds a monthly limit's credits restored.
	 */
	async cronBudgetSuppression(
		this: RuntimeParentTurnsHost,
	): Promise<CronBudgetSuppression | null> {
		const stored = await this.ctx.storage
			.get<CronBudgetSuppression>(CRON_BUDGET_SUPPRESSION_STORAGE_KEY)
			.catch(() => undefined);
		const orgId = identityValue(this.state.orgId);
		const tediId = identityValue(this.state.tediId);
		if (stored && shouldSuppressCronForBudget(stored, Date.now())) {
			if (
				!isMonthlyLimitPause(stored) ||
				!orgId ||
				!tediId ||
				!this.env.API_SERVICE
			)
				return stored;
			await this.ensureModelPolicy();
			const credits = await readTurnCredits(this.env, {
				organizationId: orgId,
				tediId,
				modelRef: this.modelOverrideForSurface("cron")?.modelRef,
			});
			if (credits === "own_model_only") return null;
			if (credits !== "allowed") return stored;
		}
		if (stored) {
			await this.ctx.storage
				.delete(CRON_BUDGET_SUPPRESSION_STORAGE_KEY)
				.catch(() => {});
		}
		return null;
	},
	async suppressCronAfterBudgetFailure(
		this: RuntimeParentTurnsHost,
		workflowId: string,
		reason: string,
	): Promise<void> {
		const dispatch = await this.ctx.storage
			.get<WorkflowDispatchContext>(`wfctx:${workflowId}`)
			.catch(() => undefined);
		if (!dispatch?.cron) return;
		const suppression = buildCronBudgetSuppression(reason, Date.now());
		await this.ctx.storage.put(
			CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
			suppression,
		);
		console.warn(
			`[isolate.cron] ${reason}; suppressing scheduled turns until ${new Date(suppression.resetAtMs).toISOString()}`,
		);
	},
	/**
	 * The per-turn model override for a runtime SURFACE. A `{ modelRef }` shape
	 * the shared cognition catalog validates; `undefined` when that surface has no
	 * policy (→ env default). The catalog rejects a provider this body can't
	 * serve, so an Azure ref only steers the Azure deployment and a workers-ai ref
	 * only steers the Workers AI model id.
	 *
	 * Chains (see `model-policy.ts`): chat → `chatModelRef`; cron →
	 * `cronModelRef` → `chatModelRef`; observer → `observerModelRef` only. A
	 * policy carrying just `chatModelRef` therefore selects exactly what it did
	 * before the per-surface fields existed.
	 */
	modelOverrideForSurface(
		this: RuntimeParentTurnsHost,
		surface: ModelPolicySurface,
	): { modelRef: string } | undefined {
		return modelOverrideForSurface(
			this.runtimeConfigCache?.modelPolicy,
			surface,
		);
	},
	/** Interactive/default-surface override. Unchanged pre-existing behaviour. */
	modelOverrideForTurn(
		this: RuntimeParentTurnsHost,
	): { modelRef: string } | undefined {
		return this.modelOverrideForSurface("chat");
	},
	/**
	 * Azure deployment for the post-turn observer/reflector. Only an explicit
	 * `observerModelRef` moves it; with none set this is exactly
	 * `env.AZURE_OBSERVER_DEPLOYMENT`, byte-for-byte the previous behaviour.
	 * `chatModelRef` intentionally does NOT steer the observer.
	 */
	observerDeploymentForTurn(this: RuntimeParentTurnsHost): string {
		const override = this.modelOverrideForSurface("observer");
		if (!override) return this.env.AZURE_OBSERVER_DEPLOYMENT;
		// Preserve the requested identity; observerCompletion validates it against
		// the trusted catalog at its asynchronous dispatch boundary.
		const selected = parseModelRef(override.modelRef);
		return selected?.provider === "azure-openai"
			? selected.modelId
			: this.env.AZURE_OBSERVER_DEPLOYMENT;
	},
	/**
	 * Resolve this tedi's per-role model policy from the control plane
	 * (`runtime_profile_id → runtime_profiles.config.modelPolicy`)
	 * via the API service binding, again once {@link MODEL_POLICY_TTL_MS} has
	 * passed. Fail-soft: any error → the policy already loaded, else the
	 * last-known stored value, else all-null (env default). Cached in DO
	 * storage so a transient API failure still yields the last-known refs.
	 */
	async ensureModelPolicy(this: RuntimeParentTurnsHost): Promise<void> {
		const cache = this.runtimeConfigCache;
		const loaded = cache.modelPolicy;
		if (
			loaded !== undefined &&
			Date.now() - cache.modelPolicyLoadedAt < MODEL_POLICY_TTL_MS
		)
			return;
		const configGeneration = cache.generation;
		const tediId = identityValue(this.state.tediId);
		const orgId = identityValue(this.state.orgId);
		// Identity not loaded yet — leave unresolved so a later call (after
		// ensureIdentity) can still fetch the per-role policy.
		if (!tediId || !orgId) return;
		if (this.env.API_SERVICE) {
			// Real-cancel guard: this fetch runs on the cold-start path before any
			// turn-level keepAlive/idle-timeout coverage (only on a cold DO — the result
			// is cached for the DO's lifetime), so an unguarded hang here left
			// step.do("llm-round-N") stalled with zero ledger progress until the
			// ~12min orphan sweep sealed it `runtime_dropped`. Mirrors the AbortController pattern already used for
			// the Azure round's idle-timeout.
			try {
				const body = await callRpc<TediModelPolicyResponse>(
					"tedis/getModelPolicy",
					{ tediId },
					{
						apiUrl: "https://api",
						fetch: serviceBindingFetch(this.env.API_SERVICE),
						headers: tediRuntimeServiceBindingHeaders(
							tediId,
							"apps:read",
							orgId,
						),
						timeoutMs: MODEL_POLICY_FETCH_TIMEOUT_MS,
					},
				);
				if (configGeneration !== this.runtimeConfigCache.generation)
					return this.ensureModelPolicy();
				const policy = normalizeModelPolicy(body);
				this.runtimeConfigCache.modelPolicy = policy;
				this.runtimeConfigCache.modelPolicyLoadedAt = Date.now();
				await this.ctx.storage.put("model-policy", policy).catch(() => {});
				return;
			} catch (err) {
				console.warn(
					"[isolate.model-policy] getModelPolicy failed; using last-known/default",
					{ exception: exceptionTopology(err) },
				);
			}
		}
		if (loaded !== undefined) {
			// A refresh that failed keeps the policy in force and retries later.
			cache.modelPolicyLoadedAt = Date.now();
			return;
		}
		// Fall back to the last-known canonical value, else the adaptive default.
		try {
			const cached =
				await this.ctx.storage.get<TediModelPolicyResponse>("model-policy");
			if (configGeneration !== this.runtimeConfigCache.generation)
				return this.ensureModelPolicy();
			this.runtimeConfigCache.modelPolicy = normalizeModelPolicy(cached);
			this.runtimeConfigCache.modelPolicyLoadedAt = Date.now();
		} catch {
			if (configGeneration !== this.runtimeConfigCache.generation)
				return this.ensureModelPolicy();
			this.runtimeConfigCache.modelPolicy = DEFAULT_TEDI_MODEL_POLICY;
			this.runtimeConfigCache.modelPolicyLoadedAt = Date.now();
		}
	},
	getSystemPrompt(this: RuntimeParentTurnsHost): string {
		return this.state.systemPrompt || "You are a Tedix agent (a tedi).";
	},
};
