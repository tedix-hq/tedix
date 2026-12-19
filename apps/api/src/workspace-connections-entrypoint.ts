import { WorkerEntrypoint } from "cloudflare:workers";
import type { CoreChange } from "@tedix/db/core-store/work-change";

/** Dedicated RPC capability for the workspace store; no public HTTP route. */
export class WorkspaceConnectionsEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	async announceCoreChanges(changes: CoreChange[]): Promise<void> {
		const { announceCoreChanges } =
			await import("./services/work-change-signal");
		announceCoreChanges(this.env, changes, (promise) =>
			this.ctx.waitUntil(promise),
		);
	}

	async subscribeConversationToWork(
		link: import("@tedix/api-contract/schemas/workspace-work-chat").ConversationWorkLink,
	): Promise<void> {
		const { subscribeConversationToWork } =
			await import("./services/work-change-signal");
		return subscribeConversationToWork(this.env, link);
	}

	private withStore<T>(fn: () => T | Promise<T>): Promise<T> {
		return import("@tedix/db/core-store/scope").then(({ withCoreStore }) =>
			withCoreStore(this.env, fn, (promise) => this.ctx.waitUntil(promise)),
		);
	}

	async pushWorkspaceActivity(scope: {
		organizationId: string;
		workspaceId: string;
	}) {
		return this.withStore(async () => {
			const [{ coreDb, coreQueryDb }, { pushWaitingWorkspaceApprovals }] =
				await Promise.all([
					import("@tedix/db/core-store/scope"),
					import("./services/workspace-approval-push"),
				]);
			return pushWaitingWorkspaceApprovals(
				{ db: coreDb(this.env), env: this.env },
				coreQueryDb(this.env),
				Date.now(),
				scope,
			);
		});
	}

	async availableConnections(
		input: import("@tedix/api-contract/schemas/workspace-available-connections").WorkspaceConnectionDiscoveryInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-available-connections").AvailableWorkspaceConnection[]
	> {
		return this.withStore(async () => {
			const { readAvailableWorkspaceConnections } =
				await import("./services/workspace-available-connections");
			return readAvailableWorkspaceConnections(this.env, input);
		});
	}

	async readLinkedAccount(
		input: import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionReadInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionReadResult
	> {
		return this.withStore(async () => {
			const { readLinkedWorkspaceAccount } =
				await import("./services/workspace-connection-read");
			return readLinkedWorkspaceAccount(this.env, input);
		});
	}

	async readLinkedDrive(
		input: import("@tedix/api-contract/schemas/os-workspace-resources").WorkspaceChatDriveInput,
	): Promise<
		import("@tedix/api-contract/schemas/os-workspace-resources").WorkspaceChatDriveResult
	> {
		return this.withStore(async () => {
			const { readWorkspaceChatDrive } =
				await import("./services/workspace-chat-drive");
			return readWorkspaceChatDrive(this.env, input);
		});
	}

	/**
	 * Reserve credits for one workspace chat model call, on the same path the
	 * kernel and the tedi runtime use. Only the workspace object binds this
	 * entrypoint.
	 */
	async authorizeWorkspaceInference(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").AuthorizeWorkspaceInferenceInput,
	): Promise<
		import("@tedix/api-contract/schemas/runtime-entitlements").AuthorizeRuntimeInferenceResponse
	> {
		return this.withStore(async () => {
			const [{ AuthorizeWorkspaceInferenceInputSchema }, { coreDb }] =
				await Promise.all([
					import("@tedix/api-contract/schemas/runtime-entitlements"),
					import("@tedix/db/core-store/scope"),
				]);
			const { authorizeWorkspaceInference } =
				await import("./services/workspace-inference-admission");
			return authorizeWorkspaceInference({
				db: coreDb(this.env),
				env: this.env,
				request: AuthorizeWorkspaceInferenceInputSchema.parse(input),
			});
		});
	}

	/** Generate for an active CMS site through its organization's Providers. */
	async generateCmsModel(
		input: import("@tedix/api-contract/schemas/cms-generation").CmsGenerationInput,
	): Promise<
		import("@tedix/api-contract/schemas/cms-generation").CmsGenerationResult
	> {
		return this.withStore(async () => {
			const { generateCmsModel } = await import("./services/cms-generation");
			return generateCmsModel(this.env, input);
		});
	}

	/** Record the usage of a workspace chat call to the organization's own gateway. */
	async recordGatewayUsage(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").RecordGatewayUsageInput,
	): Promise<{ recorded: boolean }> {
		return this.withStore(async () => {
			const { RecordGatewayUsageInputSchema } =
				await import("@tedix/api-contract/schemas/runtime-entitlements");
			const { recordGatewayUsage } = await import("./services/gateway-usage");
			return recordGatewayUsage(
				this.env,
				RecordGatewayUsageInputSchema.parse(input),
			);
		});
	}

	/** Record the usage of a workspace chat call an own Workers AI key paid. */
	async recordProviderKeyUsage(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").RecordProviderKeyUsageInput,
	): Promise<{ recorded: boolean }> {
		return this.withStore(async () => {
			const [{ RecordProviderKeyUsageInputSchema }, { coreDb }] =
				await Promise.all([
					import("@tedix/api-contract/schemas/runtime-entitlements"),
					import("@tedix/db/core-store/scope"),
				]);
			const { recordProviderKeyUsage } =
				await import("./services/provider-key-usage");
			return recordProviderKeyUsage({
				db: coreDb(this.env),
				env: this.env,
				request: RecordProviderKeyUsageInputSchema.parse(input),
			});
		});
	}

	/**
	 * Admit a CMS tenant's AI Search upload or query before the CMS runtime
	 * sends it: the site's organization pays, its residency and caps apply,
	 * and a refusal throws before any content leaves.
	 */
	async admitCmsAiSearch(
		input: import("@tedix/api-contract/schemas/retrieval-admission").CmsAiSearchAdmissionInput,
	): Promise<
		import("@tedix/api-contract/schemas/retrieval-admission").CmsAiSearchAdmission
	> {
		return this.withStore(async () => {
			const [
				{ CmsAiSearchAdmissionInputSchema },
				{ coreDb },
				{ getCmsSiteById },
			] = await Promise.all([
				import("@tedix/api-contract/schemas/retrieval-admission"),
				import("@tedix/db/core-store/scope"),
				import("@tedix/db/queries/cms-sites/records"),
			]);
			const request = CmsAiSearchAdmissionInputSchema.parse(input);
			const site = await getCmsSiteById(coreDb(this.env), request.siteId);
			if (!site?.organizationId)
				throw new Error(
					"AI Search needs the CMS site's organization. No model request was sent.",
				);
			const { admitRetrievalCall, retrievalTokenEstimate } =
				await import("./services/retrieval-model-admission");
			const { AI_SEARCH_EMBEDDING_MODEL } =
				await import("@tedix/api-contract/schemas/retrieval-models");
			const surface =
				request.operation === "index"
					? ("cms_ai_search_index" as const)
					: ("cms_ai_search_query" as const);
			const admission = await admitRetrievalCall(this.env, {
				organizationId: site.organizationId,
				surface,
				model: AI_SEARCH_EMBEDDING_MODEL,
				inputTokens: retrievalTokenEstimate(request.inputCharacters),
				tedixAccountOnly: true,
			});
			return {
				organizationId: admission.organizationId,
				surface,
				model: admission.model,
				payer: "tedix",
				executionId: admission.executionId,
				billingReservationId: admission.billingReservationId,
			};
		});
	}

	/** Record what an admitted CMS AI Search call used, or return its hold. */
	async recordCmsAiSearchUsage(
		input: import("@tedix/api-contract/schemas/retrieval-admission").RecordCmsAiSearchUsageInput,
	): Promise<void> {
		return this.withStore(async () => {
			const [{ RecordCmsAiSearchUsageInputSchema }, { coreDb }] =
				await Promise.all([
					import("@tedix/api-contract/schemas/retrieval-admission"),
					import("@tedix/db/core-store/scope"),
				]);
			const request = RecordCmsAiSearchUsageInputSchema.parse(input);
			const { recordRetrievalUsage, retrievalTokenEstimate } =
				await import("./services/retrieval-model-admission");
			await recordRetrievalUsage(
				coreDb(this.env),
				this.env,
				{ ...request.admission, ownKey: null },
				{
					sent: request.sent,
					inputTokens: retrievalTokenEstimate(request.inputCharacters),
					callDurationMs: request.callDurationMs,
				},
			);
		});
	}

	/** Return the hold of a workspace chat call that never used it. */
	async releaseInferenceReservation(
		input: import("@tedix/api-contract/schemas/runtime-entitlements").ReleaseInferenceReservationInput,
	): Promise<{ released: boolean }> {
		return this.withStore(async () => {
			const { ReleaseInferenceReservationInputSchema } =
				await import("@tedix/api-contract/schemas/runtime-entitlements");
			const { releaseInferenceReservation } =
				await import("./services/workspace-inference-admission");
			return releaseInferenceReservation({
				wallet: (await import("./lib/wallet-rpc")).walletRpc(this.env),
				request: ReleaseInferenceReservationInputSchema.parse(input),
			});
		});
	}

	/** Record a person's tray decision on a held linked-account read. */
	async decideLinkedAccountApproval(
		input: import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionDecisionInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionDecisionResult
	> {
		return this.withStore(async () => {
			const { decideLinkedWorkspaceAccountApproval } =
				await import("./services/workspace-connection-read");
			return decideLinkedWorkspaceAccountApproval(this.env, input);
		});
	}

	/**
	 * List the organization's machines, queue a tool call for one, or read a
	 * call, for the person who sent a workspace chat turn.
	 */
	async useMachine(
		input: import("@tedix/api-contract/schemas/workspace-machine").WorkspaceMachineInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-machine").WorkspaceMachineResult
	> {
		return this.withStore(async () => {
			const { useWorkspaceMachine } =
				await import("./services/workspace-machine");
			return useWorkspaceMachine(this.env, input);
		});
	}

	/** Offer local models, queue a turn on the sender's computer, or read its answer. */
	async useRunnerChatTurn(
		input: import("@tedix/api-contract/schemas/runner-chat-turn").RunnerChatTurnInput,
	): Promise<
		import("@tedix/api-contract/schemas/runner-chat-turn").RunnerChatTurnResult
	> {
		return this.withStore(async () => {
			const { useRunnerChatTurn } =
				await import("./services/workspace-runner-turn");
			return useRunnerChatTurn(this.env, input);
		});
	}

	/** Publish the sender's conversation draft through the app author procedures. */
	async publishWorkspaceAppDraft(
		input: import("@tedix/api-contract/schemas/workspace-app-draft").WorkspacePublishAppDraft,
	) {
		return this.withStore(async () => {
			const { publishWorkspaceAppDraft } =
				await import("./services/workspace-app-draft");
			return publishWorkspaceAppDraft(this.env, input);
		});
	}

	/** Discard the sender's conversation draft through the card's procedure. */
	async discardWorkspaceAppDraft(
		input: import("@tedix/api-contract/schemas/workspace-app-draft").WorkspaceDiscardAppDraft,
	) {
		return this.withStore(async () => {
			const { discardWorkspaceAppDraft } =
				await import("./services/workspace-app-draft");
			return discardWorkspaceAppDraft(this.env, input);
		});
	}

	/** Save the sender's picture bytes as a workspace image file. */
	async saveWorkspaceImage(
		input: import("@tedix/api-contract/schemas/workspace-image").WorkspaceSaveImage,
	) {
		return this.withStore(async () => {
			const { saveWorkspaceImage } = await import("./services/workspace-image");
			return saveWorkspaceImage(this.env, input);
		});
	}

	/** Generate a picture on the organization's gateway and save it. */
	async generateWorkspaceImage(
		input: import("@tedix/api-contract/schemas/workspace-image").WorkspaceGenerateImage,
	) {
		return this.withStore(async () => {
			const { generateWorkspaceImage } =
				await import("./services/workspace-image");
			return generateWorkspaceImage(this.env, input);
		});
	}

	/** Run the same file actions available to workspace authors in OS. */
	async workspaceFileAction(
		input: import("@tedix/api-contract/schemas/workspace-file-action").WorkspaceFileRequest,
	) {
		return this.withStore(async () => {
			const { workspaceFileAction } =
				await import("./services/workspace-file-action");
			return workspaceFileAction(this.env, input);
		});
	}

	/** List an app's declared steps as the person who sent the turn. */
	async listWorkspaceAppOperations(
		input: import("@tedix/api-contract/schemas/workspace-app-operation").WorkspaceListAppOperations,
	) {
		return this.withStore(async () => {
			const { listWorkspaceAppOperations } =
				await import("./services/workspace-app-operation");
			return listWorkspaceAppOperations(this.env, input);
		});
	}

	/** Run one declared app step as the person who sent the turn. */
	async runWorkspaceAppOperation(
		input: import("@tedix/api-contract/schemas/workspace-app-operation").WorkspaceRunAppOperation,
	) {
		return this.withStore(async () => {
			const { runWorkspaceAppOperation } =
				await import("./services/workspace-app-operation");
			return runWorkspaceAppOperation(this.env, input);
		});
	}

	/** List the sender's open Work requests or apply their approved answer. */
	async workspaceWorkInbox(
		input: import("@tedix/api-contract/schemas/workspace-work-inbox").WorkspaceWorkInboxInput,
	) {
		return this.withStore(async () => {
			const { workspaceWorkInbox } =
				await import("./rpc/routers/work-interactions-delegation");
			return workspaceWorkInbox(this.env, input, (promise) =>
				this.ctx.waitUntil(promise),
			);
		});
	}

	/** The workspaces the sender may move this chat to. */
	async listChatDestinations(
		input: import("@tedix/api-contract/schemas/workspace-chat-destinations").WorkspaceChatDestinationsInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-chat-destinations").WorkspaceChatDestinationsResult
	> {
		return this.withStore(async () => {
			const { listWorkspaceChatDestinations } =
				await import("./services/workspace-chat-destinations");
			return listWorkspaceChatDestinations(this.env, input);
		});
	}

	/** Read personal memory only in a workspace nobody but the sender can open. */
	async readPersonMemory(
		input: import("@tedix/api-contract/schemas/workspace-person-memory").WorkspacePersonMemoryInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-person-memory").WorkspacePersonMemoryResult
	> {
		return this.withStore(async () => {
			const { readWorkspacePersonMemory } =
				await import("./services/workspace-person-memory");
			return readWorkspacePersonMemory(this.env, input);
		});
	}
}
