import { CallNotApplied } from "./call-failure";
import type {
	AppOperations,
	WorkspaceListAppOperations,
	WorkspaceRunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import {
	APP_DRAFT_WAITS_FOR_CARD,
	type StagedAppDraft,
	WorkspaceDiscardAppDraft,
	WorkspacePublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type { AvailableWorkspaceConnection } from "@tedix/api-contract/schemas/workspace-available-connections";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { describeOsAppDraft } from "@tedix/db/queries/os-workspaces/collaboration";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import { notifyOutputRevision } from "@tedix/workspace-feed/output-revision-notice";
import type { AccountService } from "./accounts";
import type { CreatedApp } from "./data-port";
import { TenantDataPort } from "./data-port-tenant";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog } from "./log";
import type { WorkspaceStorage } from "./runtime";
import { validateWorkspaceAppSource } from "./sandbox";
import type { StagedChanges } from "./staged-change-store";
import { type StagedCapture, stagedDataPort } from "./staged-changes";
import { turnFailureReason } from "./turn-failure";
import type { TurnPolicy } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";

interface Host {
	readonly env: WorkspaceEnv;
	readonly store: WorkspaceStorage;
	readonly events: Pick<SqlEventLedger, "append">;
	readonly staged: StagedChanges;
	db(): TenantStoreDb;
	turn(turnId: string): TurnRow | undefined;
	accountService(): AccountService;
	excludedWorkspaceWorkProject(input: {
		organizationId: string;
		viewerRole: string;
		tediId?: string | null;
	}): Promise<string | undefined>;
	publishAppDraft(input: WorkspacePublishAppDraft): Promise<CreatedApp>;
	discardAppDraft(input: WorkspaceDiscardAppDraft): Promise<void>;
	listAppOperations(input: WorkspaceListAppOperations): Promise<AppOperations>;
	runAppOperation(
		input: WorkspaceRunAppOperation,
	): Promise<{ result: unknown }>;
	initializeOutputs(scope: WorkspaceScope): Promise<void>;
	commitOutput: ReturnType<
		typeof createWorkspaceOutputProjection
	>["commitOutput"];
	writeOutputs: ReturnType<
		typeof createWorkspaceOutputProjection
	>["writeOutputs"];
}

export function createWorkspaceDataPorts(host: Host) {
	const connectionInventories = new Map<
		string,
		Promise<AvailableWorkspaceConnection[]>
	>();

	/**
	 * The sender's connection inventory, read once per turn and shared by
	 * resources.list(), available(), requestLink() and requestConnection().
	 * A failed read is not kept, so a later call in the turn may retry.
	 */
	function turnConnections(
		scope: WorkspaceScope,
		turnId: string,
		userId: string,
	) {
		const key = `${turnId}:${userId}`;
		let read = connectionInventories.get(key);
		if (!read) {
			const api = host.accountService();
			if (!api.availableConnections)
				return Promise.reject(new Error("Connection discovery is unavailable"));
			read = Promise.resolve(api.availableConnections({ ...scope, userId }));
			connectionInventories.set(key, read);
			read.catch(() => {
				if (connectionInventories.get(key) === read)
					connectionInventories.delete(key);
			});
		}
		return read;
	}

	function forgetTurnConnections(turnId: string) {
		for (const key of connectionInventories.keys())
			if (key.startsWith(`${turnId}:`)) connectionInventories.delete(key);
	}

	/**
	 * The data a binding reads and writes. In a conversation it shows that
	 * conversation's staged changes; with `staging`, file writes only reach
	 * them.
	 */
	function dataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: TurnPolicy,
		staging?: StagedCapture,
	) {
		const port = tenantDataPort(scope, actorKind, turn, policy);
		return turn
			? stagedDataPort(port, host.staged, turn.conversationId, staging)
			: port;
	}

	function tenantDataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: Pick<TurnPolicy, "shared"> &
			Partial<Pick<TurnPolicy, "mode" | "personSent" | "backgroundMode">>,
	) {
		// The person who started the turn, also when a guest tedi answers it.
		const started = turn ? host.turn(turn.turnId) : undefined;
		const stageAppDraft = (
			turn: { conversationId: string; turnId: string },
			draft: StagedAppDraft,
		) => {
			host.store.put(
				`app-draft:${turn.conversationId}:${draft.proposalId}`,
				draft,
			);
			const cardKey = `app-draft-card:${draft.proposalId}`;
			if (policy?.mode !== "auto" || host.store.get<boolean>(cardKey)) {
				host.store.put(cardKey, true);
				host.events.append(turn.conversationId, {
					type: "app_draft.staged",
					turnId: turn.turnId,
					draft,
				});
				return;
			}
			// In Auto the agent publishes next, so no card yet. The turn
			// shows one when it ends with this draft still unpublished.
			const openKey = `app-draft-open:${turn.turnId}`;
			host.store.put(openKey, [
				...(host.store.get<StagedAppDraft[]>(openKey) ?? []).filter(
					(open) => open.proposalId !== draft.proposalId,
				),
				draft,
			]);
		};
		return new TenantDataPort({
			...scope,
			tenant: host.db(),
			core: coreQueryDb(host.env),
			bucket: host.env.R2_BUCKET,
			workspaceFiles: host.env.SKILL_ARTIFACTS,
			actorKind,
			actingUserId: started?.actor_kind === "user" ? started.actor_id : null,
			excludedWorkProject: (viewerRole) =>
				host.excludedWorkspaceWorkProject({
					organizationId: scope.organizationId,
					viewerRole,
					tediId: started?.tedi_id,
				}),
			availableConnections:
				turn && started?.actor_kind === "user"
					? () => turnConnections(scope, turn.turnId, started.actor_id)
					: undefined,
			// The person sent it and nobody else can open the workspace.
			personScope: policy ? !policy.shared : false,
			approvalMode: policy?.mode,
			requireRunOperator: policy?.backgroundMode === "auto",
			answeringTediId: started?.tedi_id ?? null,
			conversationId: turn?.conversationId,
			agentTurnId: turn?.turnId,
			appDraftTakenOver: turn
				? (draft, conflicted) => {
						// An agent that resolved conflicts never publishes on its own.
						if (conflicted) {
							host.store.put(`app-draft-review:${draft.proposalId}`, true);
							host.store.put(`app-draft-card:${draft.proposalId}`, true);
						}
						stageAppDraft(turn, draft);
					}
				: undefined,
			appDraftStaged: turn ? (draft) => stageAppDraft(turn, draft) : undefined,
			publishAppDraft: async (input) => {
				const waits = APP_DRAFT_WAITS_FOR_CARD;
				if (host.store.get<boolean>(`app-draft-review:${input.proposalId}`))
					throw new CallNotApplied(
						`This draft combines edits that clashed with a newer version of the app, so a person checks the result before it goes live, even in Auto. ${waits}`,
					);
				if (!turn || started?.actor_kind !== "user" || !policy?.personSent)
					throw new CallNotApplied(
						`Only a person's own message can publish an app draft without asking. ${waits}`,
					);
				if (policy.mode !== "auto")
					throw new CallNotApplied(
						`This chat's approval mode asks before publishing app changes. ${waits}`,
					);
				const draft = await knownAppDraft(scope, turn, input);
				if (
					!draft ||
					draft.appId !== input.appId ||
					draft.sequence !== input.expectedSequence
				)
					throw new CallNotApplied(
						"Draft changed or was not staged by this conversation",
					);
				const published = await host.publishAppDraft({
					...input,
					...scope,
					conversationId: turn.conversationId,
					turnId: turn.turnId,
					userId: started.actor_id,
				});
				host.events.append(turn.conversationId, {
					type: "app_draft.staged",
					turnId: turn.turnId,
					draft: { ...draft, summary: input.rationale },
				});
				const openKey = `app-draft-open:${turn.turnId}`;
				host.store.put(
					openKey,
					(host.store.get<StagedAppDraft[]>(openKey) ?? []).filter(
						(open) => open.proposalId !== input.proposalId,
					),
				);
				return published;
			},
			// Only this chat's own draft, and only when its person asks.
			discardAppDraft:
				turn && started?.actor_kind === "user" && policy?.personSent
					? async (input) => {
							const draft = await knownAppDraft(scope, turn, input);
							if (
								!draft ||
								draft.appId !== input.appId ||
								draft.sequence !== input.expectedSequence
							)
								throw new CallNotApplied(
									"Draft changed or was not staged by this conversation",
								);
							await host.discardAppDraft({
								...input,
								...scope,
								conversationId: turn.conversationId,
								turnId: turn.turnId,
								userId: started.actor_id,
							});
							const openKey = `app-draft-open:${turn.turnId}`;
							host.store.put(
								openKey,
								(host.store.get<StagedAppDraft[]>(openKey) ?? []).filter(
									(open) => open.proposalId !== input.proposalId,
								),
							);
							return { discarded: true as const };
						}
					: undefined,
			// App steps run as the person who sent the turn; the API re-checks
			// their workspace access and the app's grants on every call.
			listAppOperations:
				turn && started?.actor_kind === "user" && policy?.personSent
					? (input) =>
							host.listAppOperations({
								...input,
								...scope,
								turnId: turn.turnId,
								userId: started.actor_id,
							})
					: undefined,
			runAppOperation:
				turn && started?.actor_kind === "user" && policy?.personSent
					? (input) =>
							host.runAppOperation({
								...input,
								...scope,
								turnId: turn.turnId,
								userId: started.actor_id,
							})
					: undefined,
			validateAppSource: (files, date) =>
				validateWorkspaceAppSource(host.env.LOADER, files, date),
			assertWorkspaceAuthority: () => host.initializeOutputs(scope),
			commitOutput: (outputId, write) =>
				host.commitOutput(scope, outputId, write),
			commitResource: (write) => host.writeOutputs(write),
			// Saves through the API notify there; the agent's saves land here.
			notifyOutputRevision: (notice, kind) =>
				notifyOutputRevision(
					{
						db: coreQueryDb(host.env),
						rooms: host.env.COLLAB_ROOM,
						development: host.env.ENVIRONMENT === "development",
					},
					{ ...scope, kind },
					notice,
				),
		});
	}

	/**
	 * The draft a publish names, as this conversation staged it. A draft staged
	 * before chats kept draft cards has no record here, so it is read from its
	 * proposal and kept: the publish can then show its card.
	 */
	async function knownAppDraft(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		input: { appId?: unknown; proposalId?: unknown } | undefined,
	): Promise<StagedAppDraft | undefined> {
		if (typeof input?.proposalId !== "string") return undefined;
		const key = `app-draft:${turn.conversationId}:${input.proposalId}`;
		const kept = host.store.get<StagedAppDraft>(key);
		if (kept || typeof input.appId !== "string") return kept;
		const open = await dataPort(scope, "user", {
			conversationId: turn.conversationId,
			turnId: turn.turnId,
		})
			.openAppDraft(input.appId)
			.catch(() => undefined);
		if (open?.proposalId !== input.proposalId) return undefined;
		host.store.put(key, open);
		return open;
	}

	/**
	 * Keeps the agent's sentence with the draft itself. The draft waits either
	 * way, so a failed save costs only the sentence.
	 */
	async function describeAppDraft(
		scope: WorkspaceScope,
		turn: { conversationId: string },
		draft: StagedAppDraft,
		summary: string,
	): Promise<void> {
		await describeOsAppDraft(coreQueryDb(host.env), {
			organizationId: scope.organizationId,
			proposalId: draft.proposalId,
			expectedSequence: draft.sequence,
			conversationId: turn.conversationId,
			summary,
		}).catch((error: unknown) =>
			workspaceLog.warn("App draft sentence not saved", {
				event: "workspace.app_draft_sentence_failed",
				reason: turnFailureReason(error),
			}),
		);
	}

	/**
	 * Before a turn ends: the card for each app draft it staged in Auto and did
	 * not publish, so the person can accept or discard it from the chat.
	 */
	function showOpenAppDrafts(conversationId: string, turnId: string) {
		const openKey = `app-draft-open:${turnId}`;
		const open = host.store.get<StagedAppDraft[]>(openKey);
		if (!open) return;
		host.store.delete(openKey);
		for (const draft of open) {
			const cardKey = `app-draft-card:${draft.proposalId}`;
			if (host.store.get<boolean>(cardKey)) continue;
			host.store.put(cardKey, true);
			host.events.append(conversationId, {
				type: "app_draft.staged",
				turnId,
				draft,
			});
		}
	}

	return {
		dataPort,
		tenantDataPort,
		turnConnections,
		forgetTurnConnections,
		knownAppDraft,
		describeAppDraft,
		showOpenAppDrafts,
	};
}
