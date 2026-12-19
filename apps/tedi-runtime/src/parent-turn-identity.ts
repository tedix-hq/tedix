import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { serializeException } from "@tedix/worker-kit/logger";
import { encodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { hashAnalyticsLabel } from "@tedix/api-contract/schemas/facet-turn-analytics";
import {
	type BrowserHostnamePolicy,
	BrowserHostnamePolicySchema,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import {
	type TediBudgets,
	TediBudgetsSchema,
	type ToolPolicy,
	ToolPolicySchema,
} from "@tedix/api-contract/schemas/tedi-config";
import {
	type WebSearchPolicy,
	WebSearchPolicySchema,
} from "@tedix/api-contract/schemas/web-search";
import {
	getTediRuntimeChannels,
	getTediRuntimeEncryptedSecret,
	getTediRuntimeGovernance,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import { decryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION } from "./artifacts-contract";
import type { HttpPlatformClient } from "./brain/platform-client";
import { inferenceSource } from "./inference-guardrails";
import { type AigMetadata } from "./llm";
import { resolveBrainBridgePlatformClient } from "./platform-client-factory";
import { identityValue } from "./facet-turn-context";
import {
	AGENT_PROMPT_VERSION,
	AGENT_RUNTIME_PROMPT,
} from "./runtime-tool-guidance";
import { resolveTediBudgets } from "./tedi-governance";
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
	): Promise<{
		budgets: TediBudgets;
		organizationBrowserEgress?: BrowserHostnamePolicy;
		organizationWebSearch?: WebSearchPolicy;
		poppyAgentEnabled?: boolean;
		toolPolicy: ToolPolicy;
	}> {
		const defaults = {
			budgets: TediBudgetsSchema.parse({}),
			toolPolicy: ToolPolicySchema.parse({}),
		};
		const failClosed = {
			budgets: { ...defaults.budgets, browserBudgetDaily: 0 },
			poppyAgentEnabled: false,
			toolPolicy: {
				...defaults.toolPolicy,
				browser: "always-approve" as const,
			},
		};
		const key = identityValue(tediId);
		if (!key) return failClosed;
		try {
			const row = await getTediRuntimeGovernance(coreQueryDb(this.env), key);
			const decode = (value: unknown): unknown =>
				typeof value === "string" ? JSON.parse(value) : value;
			const organizationMetadata = decode(row?.organizationMetadata) as {
				browserEgress?: unknown;
				webSearch?: unknown;
			} | null;
			// Opt-in switch: an invalid value reads as off instead of failing
			// the rest of the governance load closed.
			const webSearch = WebSearchPolicySchema.safeParse(
				organizationMetadata?.webSearch,
			);
			return {
				budgets: resolveTediBudgets(decode(row?.budgets)),
				organizationBrowserEgress: BrowserHostnamePolicySchema.optional().parse(
					organizationMetadata?.browserEgress,
				),
				organizationWebSearch: webSearch.success ? webSearch.data : undefined,
				poppyAgentEnabled: row?.poppyAgentEnabled === 1,
				toolPolicy: ToolPolicySchema.parse(decode(row?.toolPolicy) ?? {}),
			};
		} catch (error) {
			console.error(
				`[isolate.governance] failed to load policy/budgets for ${tediId}; using fail-safe defaults`,
				{ exception: serializeException(error) },
			);
			return failClosed;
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
		hints?: {
			slug?: string;
			tediId?: string;
			orgId?: string;
			authSubject?: string;
		},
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
	): {
		slug?: string;
		tediId?: string;
		orgId?: string;
		authSubject?: string;
	} {
		return {
			slug: headers.get("X-Tedi-Slug") ?? undefined,
			tediId: headers.get("X-Tedi-Id") ?? undefined,
			orgId: headers.get("X-Tedi-Org-Id") ?? undefined,
			// Set by `authenticateAcpUpgrade` in apps/tedi-runtime/src/index.ts
			// for authenticated WS upgrades. Plumbed onto `state.authSubject`
			// so rationale / audit records can attribute the verified owner.
			authSubject: headers.get("X-Tedi-Auth-Subject") ?? undefined,
		};
	},
	/**
	 * Parent governance: model + system prompt + base tools.
	 * MCP tools are per-turn (they need a freshly-bound runtime) so they're
	 * added in `beforeTurn`.
	 */
	/**
	 * Per-tedi AI Gateway attribution tags (`cf-aig-metadata`) for this DO's LLM
	 * calls. Every paid call carries an explicit run, work-item/system purpose,
	 * hashed session, and filterable source. System maintenance never degrades
	 * to silent null attribution.
	 */
	tediAigMetadata(
		this: RuntimeParentTurnsHost,
		source?: string,
		correlation?: {
			runId?: string;
			sessionKey?: string;
			workItemId?: string;
			actingUserId?: string;
		},
	): AigMetadata {
		const purpose = source ?? inferenceSource(correlation?.sessionKey, "chat");
		const candidateBinding = this.activeTurnBinding;
		// Facets pass an immutable run id. Never borrow a mutable parent binding
		// from another concurrent turn merely to fill its work-item field.
		const binding =
			correlation?.runId && candidateBinding?.runId === correlation.runId
				? candidateBinding
				: null;
		const runId =
			correlation?.runId ??
			binding?.runId ??
			`system:${this.state.tediId ?? "unknown"}:${purpose}`;
		const sessionKey =
			correlation?.sessionKey ?? binding?.sessionKey ?? `system:${purpose}`;
		const workItemId =
			correlation?.workItemId ?? binding?.workItemId ?? `system:${purpose}`;
		return {
			tediId: this.state.tediId,
			orgId: this.state.orgId,
			sessionKeyHash: hashAnalyticsLabel(sessionKey),
			source: purpose,
			attribution: encodeAiGatewayAttribution({
				runId,
				workItemId,
			}),
			// Admission-only: member caps follow the person who started the turn.
			...(correlation?.actingUserId
				? { actingUserId: correlation.actingUserId }
				: {}),
		};
	},
};
