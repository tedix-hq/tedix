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
import { TELEGRAM_SECRET_NAME } from "@tedix/db/utils/telegram-secret";
import {
	composeSystemPrompt,
	composeGuestSystemPrompt,
	readIdentityFilesWithDiagnostics,
} from "./workspace";
import { provisionMissingIdentityFiles } from "./identity-provisioning";
import type { RuntimeParentTurnsHost } from "./runtime-parent-turns";
import { assertStoredOwner } from "./stored-owner";

const GOVERNANCE_CACHE_TTL_MS = 30_000;

/** The running file load of each object, outside start-up. */
const fileLoads = new WeakMap<
	DurableObjectState,
	ReturnType<typeof loadIdentityFiles>
>();

/** Remote file reads, plus writing the files a new tedi does not have yet. */
async function loadIdentityFiles(
	env: RuntimeParentTurnsHost["env"],
	input: { tediId: string; orgId: string; slug: string },
) {
	const identity = await readIdentityFilesWithDiagnostics({
		tediId: input.tediId,
		artifacts: env.ARTIFACTS,
		artifactsAccountId: env.CF_ACCOUNT_ID,
		artifactsNamespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
	});

	const provisioned = input.orgId
		? await provisionMissingIdentityFiles(env, {
				tediId: input.tediId,
				organizationId: input.orgId,
				slug: input.slug,
				diagnostics: identity.diagnostics,
			})
		: [];
	const files = [...identity.files, ...provisioned];
	// The files are committed now. Leaving them marked missing makes the next
	// load read the repo again.
	const written = new Set(provisioned.map((file) => file.key));
	const identityDiagnostics = {
		...identity.diagnostics,
		missingFiles: identity.diagnostics.missingFiles.filter(
			(path) => !written.has(path),
		),
	};
	return { files, identityDiagnostics };
}

function governanceState(governance: ParentTurnGovernance) {
	return {
		organizationBrowserEgress: governance.organizationBrowserEgress,
		organizationWebSearch: governance.organizationWebSearch,
		poppyAgentEnabled: governance.poppyAgentEnabled,
		toolPolicy: governance.toolPolicy,
		budgets: governance.budgets,
		governanceLoadedAt: Date.now(),
	};
}

export const parentTurnIdentity = {
	/**
	 * Read this tedi's per-tedi Telegram channel config from the body-neutral
	 * `tedis.channels` JSON column. Returns the `telegram` sub-config with its
	 * bot token read from `tedi_secrets`, or `null` when there is none (so the
	 * caller persists "loaded, none"). Fail-soft: a read/parse error returns null.
	 */
	async loadTelegramChannel(
		this: RuntimeParentTurnsHost,
		tediId: string,
	): Promise<TelegramChannelLike | null> {
		const key = identityValue(tediId);
		if (!key) return null;
		try {
			const channels = await getTediRuntimeChannels(coreQueryDb(this.env), key);
			const parsed =
				typeof channels === "string" ? JSON.parse(channels) : channels;
			const stored = (parsed as { telegram?: TelegramChannelLike } | null)
				?.telegram;
			if (!stored) return null;
			// A token never comes from the channels column, even a stale copy.
			const { botToken: _stale, ...telegram } = stored;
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
			return null;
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
	 *
	 * `atStartup` is for `onStart` only: Cloudflare resets the object when
	 * start-up passes 30 s, which a first file load can do. Start-up therefore
	 * never loads files an object has not had, and never waits for a load.
	 */
	async ensureIdentity(
		this: RuntimeParentTurnsHost,
		hints?: ParentTurnIdentityHints,
		atStartup?: boolean,
	): Promise<void> {
		if (hints) assertStoredOwner(this.state, hints);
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
			this.state.telegramChannel !== undefined
		) {
			if (
				!this.state.toolPolicy ||
				!this.state.budgets ||
				!this.state.governanceLoadedAt ||
				Date.now() - this.state.governanceLoadedAt > GOVERNANCE_CACHE_TTL_MS
			) {
				const governance = await this.loadTediGovernance(cachedTediId);
				if (configGeneration !== this.runtimeConfigCache.generation)
					return this.ensureIdentity(hints, atStartup);
				this.setState({
					...this.state,
					...governanceState(governance),
				});
			}
			// Warm path: identity already cached — reconcile policy-pack crons once.
			this.maybeReconcileCrons();
			return;
		}
		const knownSlug = hintSlug ?? cachedSlug;
		let resolvedSlug = knownSlug ?? identityValue(this.name) ?? "tedi";
		let tediId = hintTediId ?? cachedTediId;
		let orgId = hintOrgId ?? cachedOrgId ?? "";

		// The object name is a storage id, so a missing slug is looked up too.
		if (!tediId || !knownSlug) {
			const resolved = await this.resolveIdentityFromD1();
			if (resolved) {
				assertStoredOwner(resolved, { tediId, orgId });
				tediId = resolved.tediId;
				orgId = orgId || resolved.orgId;
				resolvedSlug = resolved.slug;
			}
		}

		if (!tediId) {
			this.setState({
				...this.state,
				slug: knownSlug ?? "",
				orgId,
				identityLoaded: false,
				authSubject: hints?.authSubject ?? this.state.authSubject,
			});
			throw new Error(
				`Unable to resolve isolate tedi identity for ${resolvedSlug}`,
			);
		}
		if (
			atStartup &&
			this.state.identityDiagnostics?.missingFiles.length !== 0
		) {
			// Database facts only. The first caller outside start-up loads files.
			const telegramChannel = await this.loadTelegramChannel(tediId);
			const governance = await this.loadTediGovernance(tediId);
			if (configGeneration !== this.runtimeConfigCache.generation)
				return this.ensureIdentity(hints, atStartup);
			this.setState({
				...this.state,
				...governanceState(governance),
				slug: resolvedSlug,
				tediId,
				orgId,
				telegramChannel,
			});
			this.maybeReconcileCrons();
			return;
		}
		// Callers that arrive together share one load: two first loads would both
		// write the files, and the loser would keep an empty prompt.
		const input = { tediId, orgId, slug: resolvedSlug };
		let load = atStartup ? undefined : fileLoads.get(this.ctx);
		if (!load) {
			load = loadIdentityFiles(this.env, input);
			if (!atStartup) {
				fileLoads.set(this.ctx, load);
				const forget = () => fileLoads.delete(this.ctx);
				void load.then(forget, forget);
			}
		}
		const { files, identityDiagnostics } = await load;
		if (tediId !== cachedTediId || orgId !== cachedOrgId) {
			this.platformClient = null;
		}
		const telegramChannel = await this.loadTelegramChannel(tediId);
		const governance = await this.loadTediGovernance(tediId);
		if (configGeneration !== this.runtimeConfigCache.generation)
			return this.ensureIdentity(hints, atStartup);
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
			guestSystemPrompt: composeGuestSystemPrompt(resolvedSlug, files),
			systemPromptVersion: AGENT_PROMPT_VERSION,
			identityDiagnostics,
			authSubject: hints?.authSubject ?? this.state.authSubject,
			telegramChannel,
			...governanceState(governance),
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
