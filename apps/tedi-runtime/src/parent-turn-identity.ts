import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { serializeException } from "@tedix/worker-kit/logger";
import {
	getTediRuntimeChannels,
	getTediRuntimeEncryptedSecret,
	getTediRuntimeGovernance,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import { decryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION } from "./artifacts-contract";
import type { HttpPlatformClient } from "./brain/platform-client";
import { type AigMetadata } from "./llm";
import {
	buildParentTurnAigMetadata,
	failClosedGovernance,
	normalizeParentTurnGovernance,
	type ParentTurnGovernance,
	type ParentTurnIdentityHints,
	readIdentityHints,
	type TurnAttributionCorrelation,
} from "./parent-turn-identity-normalization";
import { resolveBrainBridgePlatformClient } from "./platform-client-factory";
import { identityValue } from "./facet-turn-context";
import {
	AGENT_PROMPT_VERSION,
	AGENT_RUNTIME_PROMPT,
} from "./runtime-tool-guidance";
import { type TelegramChannelLike } from "./telegram-config";
import { telegramChannelIsCurrent } from "./telegram-secret-pilot";
import {
	isTelegramSecretPilotTarget,
	TELEGRAM_SECRET_NAME,
} from "@tedix/db/utils/telegram-secret-pilot";
import {
	composeSystemPrompt,
	readIdentityFilesWithDiagnostics,
} from "./workspace";
import { provisionMissingIdentityFiles } from "./identity-provisioning";
import type { RuntimeParentTurnsHost } from "./runtime-parent-turns";

const GOVERNANCE_CACHE_TTL_MS = 30_000;

export const parentTurnIdentity = {
	/**
	 * Read this tedi's per-tedi Telegram channel config from the body-neutral
	 * `tedis.channels` JSON column. Returns the `telegram` sub-config with its
	 * bot token read from `tedi_secrets`, or `null` when there is none (so the
	 * caller persists "loaded, none"). Fail-soft: a read/parse error returns null.
	 * The Telegram secret pilot tedi gets its config without any shared token.
	 */
	async loadTelegramChannel(
		this: RuntimeParentTurnsHost,
		tediId: string,
		orgId?: string,
	): Promise<TelegramChannelLike | null> {
		const key = identityValue(tediId);
		if (!key) return null;
		const pilot = isTelegramSecretPilotTarget(this.env, orgId, key);
		try {
			const channels = await getTediRuntimeChannels(coreQueryDb(this.env), key);
			const parsed =
				typeof channels === "string" ? JSON.parse(channels) : channels;
			const stored = (parsed as { telegram?: TelegramChannelLike } | null)
				?.telegram;
			// A token never comes from the channels column, even a stale copy.
			const { botToken: _stale, ...config } = stored ?? {};
			if (pilot) {
				return { ...config, tokenAuthority: "owner_local" };
			}
			if (!stored) return null;
			// Only the runtime sets the owner-local marker.
			const { tokenAuthority: _marker, ...telegram } = config;
			// The token lives encrypted in `tedi_secrets`; the channels column
			// never holds it. A missing secret leaves Telegram off.
			const encrypted = await getTediRuntimeEncryptedSecret(
				coreQueryDb(this.env),
				key,
				TELEGRAM_SECRET_NAME,
			);
			if (!encrypted || !this.env.SECRETS_MASTER_KEY) return telegram;
			const botToken = await decryptTediSecret(
				this.env.SECRETS_MASTER_KEY,
				key,
				encrypted,
			);
			return { ...telegram, botToken };
		} catch (err) {
			console.warn(`[isolate.telegram] failed to load channels for ${tediId}`, {
				exception: exceptionTopology(err),
			});
			return pilot ? { tokenAuthority: "owner_local" } : null;
		}
	},
	async loadTediGovernance(
		this: RuntimeParentTurnsHost,
		tediId: string,
	): Promise<ParentTurnGovernance> {
		const key = identityValue(tediId);
		if (!key) return failClosedGovernance();
		try {
			const row = await getTediRuntimeGovernance(coreQueryDb(this.env), key);
			return normalizeParentTurnGovernance(row);
		} catch (error) {
			console.error(
				`[isolate.governance] failed to load policy/budgets for ${tediId}; using fail-safe defaults`,
				{ exception: serializeException(error) },
			);
			return failClosedGovernance();
		}
	},
	async getPlatformClient(
		this: RuntimeParentTurnsHost,
	): Promise<HttpPlatformClient | null> {
		if (this.platformClient) return this.platformClient;
		const { tediId, orgId } = this.state;
		if (!tediId) return null;
		this.platformClient = await resolveBrainBridgePlatformClient({
			env: this.env,
			tediId,
			orgId,
		});
		return this.platformClient;
	},
	/**
	 * Resolves identity once per cold start. Parent Worker injects
	 * `X-Tedi-Id` / `X-Tedi-Org-Id` / `X-Tedi-Slug` on every forwarded request,
	 * so we can hydrate without a D1 round-trip. WebSocket upgrades carry the
	 * same headers via `ConnectionContext.request`.
	 */
	async ensureIdentity(
		this: RuntimeParentTurnsHost,
		hints?: ParentTurnIdentityHints,
	): Promise<void> {
		const configGeneration = this.runtimeConfigCache.generation;
		const hintSlug = identityValue(hints?.slug);
		const hintTediId = identityValue(hints?.tediId);
		const hintOrgId = identityValue(hints?.orgId);
		const cachedSlug = identityValue(this.state.slug);
		const cachedTediId = identityValue(this.state.tediId);
		const cachedOrgId = identityValue(this.state.orgId);
		// Auth subject can change connection-to-connection (different Descope
		// users may share access to a tedi). Track separately from the
		// `identityLoaded` cache so it refreshes even on a warm DO.
		if (hints?.authSubject && this.state.authSubject !== hints.authSubject) {
			this.setState({ ...this.state, authSubject: hints.authSubject });
		}
		// Recompose when the cached prompt predates a code-level prompt change:
		// the `identityLoaded` cache otherwise pins a stale systemPrompt across
		// deploys (DO state survives code rollout). The version tag makes warm
		// DOs self-heal on their next turn — no manual reset.
		if (
			this.state.identityLoaded &&
			cachedSlug &&
			cachedTediId &&
			(!hintOrgId || cachedOrgId === hintOrgId) &&
			(!hintTediId || cachedTediId === hintTediId) &&
			this.state.systemPromptVersion === AGENT_PROMPT_VERSION &&
			this.state.identityDiagnostics &&
			this.state.identityDiagnostics.missingFiles.length === 0 &&
			telegramChannelIsCurrent(
				this.state.telegramChannel,
				isTelegramSecretPilotTarget(this.env, cachedOrgId, cachedTediId),
			)
		) {
			if (
				!this.state.toolPolicy ||
				!this.state.budgets ||
				!this.state.governanceLoadedAt ||
				Date.now() - this.state.governanceLoadedAt > GOVERNANCE_CACHE_TTL_MS
			) {
				const governance = await this.loadTediGovernance(cachedTediId);
				if (configGeneration !== this.runtimeConfigCache.generation)
					return this.ensureIdentity(hints);
				this.setState({
					...this.state,
					organizationBrowserEgress: governance.organizationBrowserEgress,
					organizationWebSearch: governance.organizationWebSearch,
					poppyAgentEnabled: governance.poppyAgentEnabled,
					toolPolicy: governance.toolPolicy,
					budgets: governance.budgets,
					governanceLoadedAt: Date.now(),
				});
			}
			// Warm path: identity already cached — reconcile policy-pack crons once.
			this.maybeReconcileCrons();
			return;
		}
		let resolvedSlug =
			hintSlug ?? cachedSlug ?? identityValue(this.name) ?? "tedi";
		let tediId = hintTediId ?? cachedTediId;
		let orgId = hintOrgId ?? cachedOrgId ?? "";

		if (!tediId) {
			const resolved = await this.resolveIdentityFromD1();
			if (resolved) {
				tediId = resolved.tediId;
				orgId = orgId || resolved.orgId;
				resolvedSlug = resolved.slug;
			}
		}

		if (!tediId) {
			this.setState({
				...this.state,
				slug: resolvedSlug,
				orgId,
				identityLoaded: false,
				authSubject: hints?.authSubject ?? this.state.authSubject,
			});
			throw new Error(
				`Unable to resolve isolate tedi identity for ${resolvedSlug}`,
			);
		}
		const identity = await readIdentityFilesWithDiagnostics({
			tediId,
			artifacts: this.env.ARTIFACTS,
			artifactsAccountId: this.env.CF_ACCOUNT_ID,
			artifactsNamespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
		});

		const files = [
			...identity.files,
			...(orgId
				? await provisionMissingIdentityFiles(this.env, {
						tediId,
						organizationId: orgId,
						slug: resolvedSlug,
						diagnostics: identity.diagnostics,
					})
				: []),
		];
		if (tediId !== cachedTediId || orgId !== cachedOrgId) {
			this.platformClient = null;
		}
		const telegramChannel = await this.loadTelegramChannel(tediId, orgId);
		const governance = await this.loadTediGovernance(tediId);
		if (configGeneration !== this.runtimeConfigCache.generation)
			return this.ensureIdentity(hints);
		if (tediId !== this.state.tediId || orgId !== this.state.orgId) {
			this.mcpRuntime = null;
			this.mcpRuntimeInit = null;
		}
		this.setState({
			...this.state,
			slug: resolvedSlug,
			tediId,
			orgId,
			identityLoaded: true,
			systemPrompt:
				composeSystemPrompt(resolvedSlug, files) + AGENT_RUNTIME_PROMPT,
			systemPromptVersion: AGENT_PROMPT_VERSION,
			identityDiagnostics: identity.diagnostics,
			authSubject: hints?.authSubject ?? this.state.authSubject,
			telegramChannel,
			organizationBrowserEgress: governance.organizationBrowserEgress,
			organizationWebSearch: governance.organizationWebSearch,
			poppyAgentEnabled: governance.poppyAgentEnabled,
			toolPolicy: governance.toolPolicy,
			budgets: governance.budgets,
			governanceLoadedAt: Date.now(),
		});
		// Cold path: identity just resolved — reconcile policy-pack crons (once,
		// off the hot path).
		this.maybeReconcileCrons();
	},
	hintsFromHeaders(
		this: RuntimeParentTurnsHost,
		headers: Headers,
	): ParentTurnIdentityHints {
		return readIdentityHints(headers);
	},
	/**
	 * Per-tedi AI Gateway attribution tags (`cf-aig-metadata`) for this DO's LLM
	 * calls. Every paid call carries an explicit run, work-item/system purpose,
	 * hashed session, and filterable source. System maintenance never degrades
	 * to silent null attribution.
	 */
	tediAigMetadata(
		this: RuntimeParentTurnsHost,
		source?: string,
		correlation?: TurnAttributionCorrelation,
	): AigMetadata {
		return buildParentTurnAigMetadata(
			this.state,
			this.activeTurnBinding,
			source,
			correlation,
		);
	},
};
