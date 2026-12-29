import type { OwnKeyFallback } from "@tedix/api-contract/schemas/model-fallback";
import type { ModelCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import {
	applyChatModelPreferences,
	type OrganizationChatModelPreferences,
} from "@tedix/api-contract/schemas/model-catalog-preferences";
import {
	isOwnComputerModelId,
	type RunnerChatTurnInput,
	type RunnerChatTurnResult,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	catalogForRunnerPolicy,
	getOrganizationChatModelPreferences,
	getPublishedModelCatalog,
} from "@tedix/db/queries/model-catalog";
import {
	getOrganizationRunnerPolicy,
	getTedixCreditsOff,
} from "@tedix/db/queries/runner-policy";
import { apiInferenceAdmission } from "./admission";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { createWorkspaceModel, type ModelPort } from "./model";
import {
	backgroundWorkspaceModel,
	type BackgroundModelRoute,
	catalogWorkspaceModels,
	type WorkspaceModelChoice,
} from "./model-catalog";
import type { WorkspaceStorage } from "./runtime";
import { type RunnerTurnPort, runnerTurnModel } from "./runner-model";
import type { TurnRow } from "./workspace-chat-rows";
import type { TurnPlan } from "./workspace-plan-types";

/** How long an object reuses the published model catalog before rereading it. */
const MODEL_CATALOG_TTL_MS = 60_000;

/**
 * The turn's model, with every call admitted against the organization's
 * credits and the tedi and member caps before it is sent.
 */
export function admittedTurnModel(
	env: WorkspaceEnv,
	ctx: DurableObjectState,
	plan: TurnPlan,
): ModelPort {
	if (!env.API_SERVICE)
		throw new Error(
			"Workspace chat cannot reserve credits: the API service binding is missing",
		);
	let ownKeyFallback: OwnKeyFallback | null = null;
	let ownProviderFailed: string | null = null;
	const model = createWorkspaceModel(
		env,
		{
			organizationId: plan.scope.organizationId,
			workspaceId: plan.scope.workspaceId,
			turnId: plan.turnId,
			tediId: plan.tediId ?? null,
			userId: plan.memberId ?? null,
			requireOwn: plan.requireOwn,
			onOwnKeyFallback: (fallback) => {
				ownKeyFallback = fallback;
			},
			onOwnProviderAnswer: (failed) => {
				ownProviderFailed = failed?.message ?? null;
			},
		},
		apiInferenceAdmission(env.API_SERVICE, ctx),
		plan.modelId,
		plan.supportsImages,
		plan.gatewayBaseUrl,
		plan.ownKey,
	);
	const { reasoningEffort } = plan;
	return {
		...model,
		ownKeyFallback: () => ownKeyFallback,
		ownProviderFailed: () => ownProviderFailed,
		stream: reasoningEffort
			? (context, options) =>
					model.stream(context, { ...options, reasoningEffort })
			: model.stream,
	};
}

/**
 * The organization's background model for a call beside the turn, such as
 * naming its conversation. It is admitted like the turn's own calls, so
 * residency, spend limits and the payer are decided for this model.
 */
export function admittedBackgroundModel(
	env: WorkspaceEnv,
	ctx: DurableObjectState,
	plan: TurnPlan,
	route: BackgroundModelRoute,
): ModelPort {
	return admittedTurnModel(env, ctx, {
		...plan,
		modelId: route.modelId,
		reasoningEffort: undefined,
		gatewayBaseUrl: route.gatewayBaseUrl,
		ownKey: route.ownKey,
		requireOwn: false,
		supportsImages: false,
	});
}

/** A reply the sender's computer still has to give. */
export interface RunnerCall {
	organizationId: string;
	workspaceId: string;
	userId: string;
	callId: string;
}
export const runnerCallKey = (turnId: string) => `runner-call:${turnId}`;

interface WorkspaceTurnModelsHost {
	readonly store: Pick<WorkspaceStorage, "get" | "delete">;
	readonly events: Pick<SqlEventLedger, "append">;
	readonly ctx: DurableObjectState;
	readonly turn: (turnId: string) => TurnRow | undefined;
	readonly env: WorkspaceEnv;
	readonly configuredModels: () => WorkspaceModelChoice[];
	readonly backgroundModelRoute: (
		organizationId: string,
	) => Promise<BackgroundModelRoute | null>;
	readonly backgroundModel: (
		plan: TurnPlan,
		route: BackgroundModelRoute,
	) => ModelPort;
	readonly runnerTurnPort: (plan: TurnPlan) => RunnerTurnPort;
}

export function createWorkspaceTurnModels(host: WorkspaceTurnModelsHost) {
	let modelCatalog: {
		entries: readonly ModelCatalogEntry[];
		/** The administrator's default model for a person's chat with a tedi. */
		personChatModelRef: string | undefined;
		readAt: number;
	} | null = null;

	/** The organization's chat model choices; reread on every turn and connect. */
	let chatModelPreferences: OrganizationChatModelPreferences | null = null;
	let newChatModelRef: string | null | undefined;

	/** The organization's Tedix credits switch as last read; see `#creditsOff`. */
	let tedixCreditsOff = false;

	/**
	 * Reread the published model catalog, narrowed to the organization's
	 * enabled providers, at most once a minute.
	 */
	async function refreshModelCatalog(organizationId: string): Promise<void> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			// The organization's hidden models and order apply at once, not after
			// the catalog's own cache expires. A failed read keeps the last list.
			try {
				chatModelPreferences = await getOrganizationChatModelPreferences(
					coreQueryDb(host.env),
					organizationId,
				);
			} catch (error) {
				console.warn("workspace chat model preferences unavailable", error);
			}
			const previousDefault = newChatModelRef;
			const db = coreQueryDb(host.env);
			const policy = await getOrganizationRunnerPolicy(db, organizationId);
			newChatModelRef = policy?.newChatModelRef;
			if (
				!newChatModelRef &&
				previousDefault === newChatModelRef &&
				modelCatalog &&
				Date.now() - modelCatalog.readAt < MODEL_CATALOG_TTL_MS
			)
				return;
			try {
				const { entries, defaults } = catalogForRunnerPolicy(
					await getPublishedModelCatalog(db),
					policy,
				);
				modelCatalog = {
					entries,
					personChatModelRef: defaults?.personChatModelRef,
					readAt: Date.now(),
				};
			} catch (error) {
				// A missing or malformed catalog offers no model; never an older list.
				modelCatalog = null;
				console.warn("workspace model catalog unavailable", error);
			}
		});
	}

	function configuredModels() {
		return catalogWorkspaceModels(
			host.env,
			applyChatModelPreferences(
				modelCatalog?.entries ?? [],
				chatModelPreferences,
			),
		);
	}

	/** The default for a person's chat: the organization's choice, else the platform's. */
	function personChatModelRef(): string | undefined {
		if (newChatModelRef !== undefined)
			return newChatModelRef ?? modelCatalog?.personChatModelRef;
		const own = chatModelPreferences?.defaultRef;
		const offered = host.configuredModels();
		// A workers-ai model is offered by its bare id; others by their ref.
		return own &&
			offered.some(({ id }) => id === own || `workers-ai/${id}` === own)
			? own
			: modelCatalog?.personChatModelRef;
	}

	/** The model a turn streams from; a test subclass returns a scripted one. */
	function modelFor(plan: TurnPlan): ModelPort {
		return admittedTurnModel(host.env, host.ctx, plan);
	}

	/**
	 * The model that names a new conversation: the organization's background
	 * model, never the turn's. Null skips naming.
	 */
	async function titleModelFor(plan: TurnPlan): Promise<ModelPort | null> {
		const route = await host.backgroundModelRoute(plan.scope.organizationId);
		return route ? host.backgroundModel(plan, route) : null;
	}

	/** The organization's background model as its runner policy reads now. */
	async function backgroundModelRoute(
		organizationId: string,
	): Promise<BackgroundModelRoute | null> {
		const db = coreQueryDb(host.env);
		const [catalog, policy] = await Promise.all([
			getPublishedModelCatalog(db),
			getOrganizationRunnerPolicy(db, organizationId),
		]);
		return backgroundWorkspaceModel(host.env, catalog, policy);
	}

	/**
	 * Whether the organization has Tedix credits off, read on every turn so a
	 * switch applies to the next message. A failed read keeps the last answer;
	 * credit admission refuses Tedix-paid calls for such an organization anyway.
	 */
	async function creditsOff(organizationId: string): Promise<boolean> {
		try {
			tedixCreditsOff = await getTedixCreditsOff(
				coreQueryDb(host.env),
				organizationId,
			);
		} catch (error) {
			console.warn("workspace Tedix credits switch unavailable", error);
		}
		return tedixCreditsOff;
	}

	function runnerChatApi() {
		return host.env.API_SERVICE as unknown as
			| {
					useRunnerChatTurn(
						input: RunnerChatTurnInput,
					): Promise<RunnerChatTurnResult>;
			  }
			| undefined;
	}

	async function localChatModels(scope: WorkspaceScope, userId: string) {
		const result = await runnerChatApi()
			?.useRunnerChatTurn({
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
				userId,
				op: "list",
			})
			.catch(() => undefined);
		return result?.status === "models" ? result.models : [];
	}

	/** Asks the sender's own computer to answer; a test subclass returns a scripted one. */
	function runnerTurnPort(plan: TurnPlan): RunnerTurnPort {
		const userId = plan.memberId;
		const api = runnerChatApi();
		const base = {
			organizationId: plan.scope.organizationId,
			workspaceId: plan.scope.workspaceId,
		};
		const refused = {
			status: "refused" as const,
			code: "tedix_credits_off",
			message:
				"Tedix credits are off, so only a message a person sends is answered, on their own computer. Switch Tedix credits on under Providers for this to run.",
		};
		return {
			queue: async ({ files, ...turn }) =>
				userId && api
					? api.useRunnerChatTurn({
							...base,
							userId,
							op: "queue",
							turn,
							...(files?.length ? { files } : {}),
							...(isOwnComputerModelId(plan.modelId)
								? { modelId: plan.modelId }
								: {}),
						})
					: refused,
			read: async (callId) =>
				userId && api
					? api.useRunnerChatTurn({ ...base, userId, op: "read", callId })
					: refused,
		};
	}

	/** Takes back a stopped reply, also when the sender's computer already answers it. */
	function stopRunnerCall(turnId: string) {
		const key = runnerCallKey(turnId);
		const waiting = host.store.get<RunnerCall>(key);
		if (!waiting) return;
		host.store.delete(key);
		const stopped = runnerChatApi()?.useRunnerChatTurn({
			...waiting,
			op: "stop",
		});
		if (stopped) host.ctx.waitUntil(stopped.catch(() => undefined));
	}

	/** The selected local model or Claude Code answers on the sender's computer. */
	function runnerModelFor(plan: TurnPlan, conversationId: string): ModelPort {
		return runnerTurnModel({
			port: host.runnerTurnPort(plan),
			modelId: plan.modelId,
			onState: (machine, state) => {
				if (host.turn(plan.turnId)?.status !== "running") return;
				host.events.append(conversationId, {
					type: "turn.runner",
					turnId: plan.turnId,
					machine,
					state,
				});
			},
		});
	}

	return {
		refreshModelCatalog,
		configuredModels,
		personChatModelRef,
		organizationNewChatModelRef: () => newChatModelRef,
		modelFor,
		titleModelFor,
		backgroundModelRoute,
		creditsOff,
		localChatModels,
		runnerTurnPort,
		stopRunnerCall,
		runnerModelFor,
		modelCatalogEntries: () => modelCatalog?.entries,
	};
}
