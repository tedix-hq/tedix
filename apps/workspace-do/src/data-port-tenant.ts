/**
 * Outputs and revisions live in the activated workspace object. Bodies are
 * gzip objects in R2 addressed by digest. Resources use the workspace object;
 * apps and Work items use the core database.
 */
import type {
	DiscardAppDraft,
	PublishAppDraft,
	StagedAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	AppOperations,
	ListAppOperations,
	RunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { DbClient } from "@tedix/db/client";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	type AllowAppReadInput,
	type RegisterAppScheduleInput,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { listOsWorkspaceProjects } from "@tedix/db/queries/os-workspaces/projects";
import { listWorkspaceResourceSummaries } from "@tedix/db/queries/durable-sqlite/workspace-resources";
import { listConnectedAccounts } from "@tedix/db/queries/connection-instances";
import { listConnectionProviderNames } from "@tedix/db/queries/connection-providers";
import { listAppsReferencingConnectionProvider } from "@tedix/db/queries/app-reference-maintenance";
import { getAppByIdWithToolsForOrganization } from "@tedix/db/queries/app-records";
import { getOsWorkspaceResource } from "@tedix/db/queries/os-workspaces/resources";
import { findWorkspaceConnectionTool } from "@tedix/db/queries/tools/discovery";
import { PersonalResourceToolBindingSchema } from "@tedix/api-contract/schemas/personal-resource-tool-binding";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { TrackWorkDraft } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkspaceOutputRevisionNotice } from "@tedix/api-contract/utils/workspace-room";
import {
	type OsOutputContent,
	type OsOutputContentInput,
} from "@tedix/api-contract/schemas/os-output-content";
import type {
	AppCode,
	AppVersion,
	TakenOverAppChange,
	WaitingAppChange,
	CreateAppInput,
	CreatedApp,
	EditAppFilesInput,
	OutputDetail,
	OutputSummary,
	ResourceSummary,
	CreateWorkInput,
	FactoryHealthReport,
	RunnerHealthReport,
	LiveRunSummary,
	OpenWorkList,
	WorkItemDetail,
	WorkItemSummary,
	WorkListOptions,
	WorkspaceDataPort,
	WorkspaceSnapshot,
	StartRunInput,
	WorkspaceRunPort,
} from "./data-port";
import { type WorkspaceFileText } from "@tedix/api-contract/utils/workspace-file-text";
import { fencedOutputBodyBucket } from "./output-storage-fence";
import type { OutputBodyBucket } from "./data-port-outputs";
import {
	readFileText,
	listOutputs,
	getOutput,
	readStagedOutputBase,
	createOutput,
	reviseOutput,
} from "./data-port-outputs";
import {
	listApps,
	getAppAccess,
	listAppVersions,
	getAppCode,
} from "./data-port-app-queries";
import {
	editAppFiles,
	openAppDraft,
	publishAppDraft,
	discardAppDraft,
} from "./data-port-app-drafts";
import {
	listAppOperations,
	runAppOperation,
	readableFileTitles,
	checkNewApp,
	createApp,
	allowAppRead,
	registerAppSchedule,
} from "./data-port-apps";
import {
	listWaitingAppChanges,
	takeOverAppChange,
} from "./data-port-app-changes";
import {
	listWork,
	listOpenWork,
	workForChat,
	getWork,
	commentOnWork,
	acceptWork,
	createWork,
	trackWork,
} from "./data-port-work";
import { runnerHealth, factoryHealth } from "./data-port-work-health";
import {
	listRuns,
	listRunProjects,
	startRun,
	readRun,
	sendRunMessage,
	stopRun,
} from "./data-port-runs";

async function mapAccountLookups<T, Result>(
	items: T[],
	load: (item: T) => Promise<Result>,
): Promise<Result[]> {
	// Leave room for other I/O within the Worker's connection limit.
	const batchSize = 4;
	const results: Result[] = [];
	for (let offset = 0; offset < items.length; offset += batchSize) {
		results.push(
			...(await Promise.all(items.slice(offset, offset + batchSize).map(load))),
		);
	}
	return results;
}

export interface TenantDataPortDeps {
	organizationId: string;
	workspaceId: string;
	tenant: TenantStoreDb;
	core: DbQueryClient;
	bucket: OutputBodyBucket;
	workspaceFiles: Pick<R2Bucket, "get">;
	actorKind: "user" | "tedi" | "external_agent" | "service";
	/**
	 * The person the turn acts for, when a person started it. Decides which
	 * personal accounts count as connected; never written anywhere.
	 */
	actingUserId?: string | null;
	availableConnections?: () => Promise<
		import("@tedix/api-contract/schemas/workspace-available-connections").AvailableWorkspaceConnection[]
	>;
	/**
	 * The acting person sent the turn themself and nobody else can open the
	 * workspace: its Work reaches every project that person may use, not
	 * only the linked ones.
	 */
	personScope?: boolean;
	/** The turn's approval mode; a run started from the turn records it. */
	approvalMode?: ApprovalMode;
	requireRunOperator?: boolean;
	/** The tedi answering the turn; its home project is the default for a run. */
	answeringTediId?: string | null;
	conversationId?: string;
	/**
	 * The agent turn writing through this port. Its saves stay attributed to
	 * the accountable actor and also record this turn, so an open editor can
	 * offer to undo an agent's change made on a person's behalf.
	 */
	agentTurnId?: string;
	appDraftStaged?: (draft: StagedAppDraft) => void;
	/** A change this chat took over; one with conflicts always waits for its card. */
	appDraftTakenOver?: (draft: StagedAppDraft, conflicted: boolean) => void;
	publishAppDraft?: (input: PublishAppDraft) => Promise<CreatedApp>;
	discardAppDraft?: (input: DiscardAppDraft) => Promise<{ discarded: true }>;
	listAppOperations?: (input: ListAppOperations) => Promise<AppOperations>;
	runAppOperation?: (input: RunAppOperation) => Promise<{ result: unknown }>;
	assertWorkspaceAuthority: () => Promise<void>;
	validateAppSource: (
		files: Record<string, string>,
		compatibilityDate?: unknown,
	) => Promise<void>;
	commitOutput: <T>(outputId: string, write: () => Promise<T>) => Promise<T>;
	commitResource: <T>(write: () => Promise<T>) => Promise<T>;
	/** Tells everyone with the workspace open that a file has a new revision. */
	notifyOutputRevision: (
		notice: WorkspaceOutputRevisionNotice,
	) => Promise<void>;
}

export class TenantDataPort implements WorkspaceDataPort, WorkspaceRunPort {
	constructor(private readonly deps: TenantDataPortDeps) {
		deps.bucket = fencedOutputBodyBucket(deps.bucket, deps.organizationId);
	}

	private get scope() {
		return {
			organizationId: this.deps.organizationId,
			workspaceId: this.deps.workspaceId,
		};
	}

	private get host() {
		return {
			deps: this.deps,
			scope: this.scope,
			workspace: () => this.workspace(),
		};
	}

	async workspace(): Promise<WorkspaceSnapshot> {
		const row = await getOsWorkspace(this.deps.core, this.scope);
		if (!row) throw new Error("Workspace not found");
		const projects = await listOsWorkspaceProjects(this.deps.core, {
			...this.scope,
			status: "active",
		});
		return {
			id: row.id,
			name: row.name,
			description: row.description,
			organizationId: row.organizationId,
			projectIds: projects.map((project) => project.projectId),
		};
	}

	async listResources(): Promise<ResourceSummary[]> {
		await this.deps.assertWorkspaceAuthority();
		const rows = await listWorkspaceResourceSummaries(
			this.deps.tenant,
			this.scope,
		);
		// Workspace files and the like need no account and no lookup.
		const providerIds = rows
			.filter((row) => row.connectionInstanceId || row.kind === "account")
			.map((row) => row.providerId);
		const person = this.deps.actingUserId ?? undefined;
		const [accounts, names] = providerIds.length
			? await Promise.all([
					listConnectedAccounts(this.deps.core, {
						organizationId: this.deps.organizationId,
						...(person ? { userId: person } : {}),
						providerIds,
					}),
					listConnectionProviderNames(this.deps.core, providerIds),
				])
			: [[], new Map<string, string>()];
		// The same rule a workspace app's read follows: an organization source
		// uses its one shared account; a personal source uses the reader's own
		// account, never its owner's on someone else's behalf.
		const defaults =
			rows.some((row) => row.kind === "account" && !row.connectionInstanceId) &&
			this.deps.availableConnections
				? await this.deps.availableConnections()
				: [];
		const connected = (row: (typeof rows)[number]) => {
			if (!row.connectionInstanceId)
				return row.kind === "account"
					? (defaults.find(
							(connection) =>
								connection.providerId === row.providerId &&
								connection.connectionScope ===
									(row.connectionScope === "user"
										? "personal"
										: "organization") &&
								!connection.connectionInstanceId,
						)?.connectedForYou ?? false)
					: null;
			const scope = row.connectionScope;
			const ofProvider = accounts.filter(
				(account) =>
					account.scope === scope && account.providerId === row.providerId,
			);
			if (scope === "user" && !person) return false;
			return scope === "user" && row.personalOwnerUserId !== person
				? ofProvider.length > 0
				: ofProvider.some((account) => account.id === row.connectionInstanceId);
		};
		return rows.map((row) => ({
			id: row.id,
			providerResourceId: row.providerResourceId,
			name: row.name,
			kind: row.kind,
			status: row.status,
			slot: row.slot,
			providerId: row.providerId,
			service: names.get(row.providerId) ?? row.providerId,
			connectionScope:
				row.connectionScope === "user" ? "personal" : "organization",
			connectionInstanceId: row.connectionInstanceId,
			providerAccess: row.providerAccess ?? null,
			connectedForYou: connected(row),
		}));
	}

	async describeAccount(resourceId: string) {
		await this.deps.assertWorkspaceAuthority();
		const resource = await getOsWorkspaceResource(this.deps.tenant, {
			...this.scope,
			resourceId,
		});
		if (resource?.status !== "active")
			throw new Error("No active linked source has that ID in this workspace.");
		if (!["user", "tenant"].includes(resource.connectionScope))
			throw new Error("This source does not use a connected account.");
		if (!resource.connectionInstanceId)
			throw new Error(
				"This workspace source has no specific account attached. Use a connected service tool for an account-wide request.",
			);
		if (resource.providerAccess?.canRead === false)
			throw new Error("This workspace source does not permit reads.");
		const { organizationId } = this.deps;
		const core = this.deps.core as DbClient;
		const { providerId, connectionInstanceId, connectionScope } = resource;
		const route = {
			organizationId,
			providerId,
			connectionInstanceId,
			connectionScope,
		};
		const candidates = await listAppsReferencingConnectionProvider(
			core,
			providerId,
			{
				organizationId,
			},
		);
		const scopes = new Set<string>(JSON.parse(resource.requiredScopes));
		const surfaces = await mapAccountLookups(
			candidates.filter(
				(candidate) => candidate.connectionProviderId === providerId,
			),
			(candidate) =>
				getAppByIdWithToolsForOrganization(core, candidate.id, organizationId),
		);
		const tools: Array<{
			name: string;
			inputSchema: unknown;
			resourcePaths: string[][];
		}> = [];
		const writeTools: typeof tools = [];
		const eligibleTools: Array<{
			appId: string;
			writing: boolean;
			tool: (typeof tools)[number];
		}> = [];
		for (const surface of surfaces) {
			const routing = surface?.app.metadata?.mcpConfig;
			if (
				!surface ||
				routing?.connectionProviderId !== providerId ||
				routing.connectionInstanceId !== connectionInstanceId ||
				routing.connectionScope !== connectionScope
			)
				continue;
			for (const tool of surface.tools) {
				const config = tool.config as ToolConfig | null;
				const auth = config?.auth;
				const annotations = resolveToolAnnotations(tool);
				const writing =
					config?.connectionReadOnly === false &&
					annotations?.readOnlyHint === false &&
					resource.providerAccess?.canWrite === true;
				const binding = PersonalResourceToolBindingSchema.safeParse(
					config?.personalResourceBinding,
				);
				if (
					!tool.enabled ||
					!["external", "mcp"].includes(config?.transport ?? "") ||
					(!writing &&
						(config?.connectionReadOnly !== true ||
							annotations?.readOnlyHint !== true)) ||
					annotations.destructiveHint === true ||
					auth?.type !== "connection" ||
					auth.connectionId !== providerId ||
					new Set(auth.scopes ?? []).size !== scopes.size ||
					!(auth.scopes ?? []).every((scope) => scopes.has(scope)) ||
					!binding.success ||
					binding.data.resourceType !== resource.resourceType ||
					binding.data.operation !== (writing ? "write" : "read") ||
					!("paths" in binding.data)
				)
					continue;
				eligibleTools.push({
					appId: surface.app.id,
					writing,
					tool: {
						name: tool.toolId,
						inputSchema: tool.inputSchema,
						resourcePaths: binding.data.paths,
					},
				});
			}
		}
		const resolvedTools = await mapAccountLookups(
			eligibleTools,
			async (entry) => {
				const resolved = await findWorkspaceConnectionTool(core, {
					...route,
					toolName: entry.tool.name,
				});
				return resolved?.appId === entry.appId ? entry : null;
			},
		);
		for (const entry of resolvedTools) {
			if (entry) (entry.writing ? writeTools : tools).push(entry.tool);
		}
		return {
			providerResourceId: resource.providerResourceId,
			tools,
			writeTools,
		};
	}

	async readFileText(file: {
		workspaceId: string;
		resourceId: string;
		chatOnly?: true;
	}): Promise<WorkspaceFileText | null> {
		return readFileText(this.host, file);
	}

	async listOutputs(options?: {
		kind?: OutputSummary["kind"];
		status?: OutputSummary["status"];
	}): Promise<OutputSummary[]> {
		return listOutputs(this.host, options);
	}

	async getOutput(outputId: string): Promise<OutputDetail | null> {
		return getOutput(this.host, outputId);
	}

	async readStagedOutputBase(
		outputId: string,
		baseRevision: number,
	): Promise<OsOutputContent | null> {
		return readStagedOutputBase(this.host, outputId, baseRevision);
	}

	async createOutput(input: {
		title: string;
		content: OsOutputContentInput;
		actorId: string;
	}): Promise<OutputDetail> {
		return createOutput(this.host, input);
	}

	async reviseOutput(input: {
		outputId: string;
		content: OsOutputContentInput;
		expectedRevision: number;
		actorId: string;
		note?: string;
	}): Promise<OutputDetail> {
		return reviseOutput(this.host, input);
	}

	async listApps(options?: { status?: "active" | "archived" }) {
		return listApps(this.host, options);
	}

	async getAppAccess(input: { appId: string }) {
		return getAppAccess(this.host, input);
	}

	async listAppVersions(input: { appId: string }): Promise<AppVersion[]> {
		return listAppVersions(this.host, input);
	}

	async getAppCode(input: {
		appId: string;
		revisionId?: string;
	}): Promise<AppCode> {
		return getAppCode(this.host, input);
	}

	async editAppFiles(
		input: EditAppFilesInput & { actorId: string },
	): Promise<AppCode> {
		return editAppFiles(this.host, input);
	}

	async openAppDraft(appId: string): Promise<StagedAppDraft | undefined> {
		return openAppDraft(this.host, appId);
	}

	async publishAppDraft(input: PublishAppDraft): Promise<CreatedApp> {
		return publishAppDraft(this.host, input);
	}

	async discardAppDraft(input: DiscardAppDraft): Promise<{ discarded: true }> {
		return discardAppDraft(this.host, input);
	}

	async listWaitingAppChanges(input: {
		appId?: string;
	}): Promise<WaitingAppChange[]> {
		return listWaitingAppChanges(this.host, input);
	}

	async takeOverAppChange(input: {
		appId: string;
		proposalId: string;
		expectedSequence: number;
	}): Promise<TakenOverAppChange> {
		return takeOverAppChange(this.host, input);
	}

	async listAppOperations(input: ListAppOperations): Promise<AppOperations> {
		return listAppOperations(this.host, input);
	}

	async runAppOperation(input: RunAppOperation): Promise<{ result: unknown }> {
		return runAppOperation(this.host, input);
	}

	async readableFileTitles(reads: unknown): Promise<string[]> {
		return readableFileTitles(this.host, reads);
	}

	async checkNewApp(input: CreateAppInput): Promise<void> {
		return checkNewApp(this.host, input);
	}

	async createApp(
		input: CreateAppInput & { actorId: string },
	): Promise<CreatedApp> {
		return createApp(this.host, input);
	}

	async allowAppRead(input: AllowAppReadInput & { actorId: string }) {
		return allowAppRead(this.host, input);
	}

	async registerAppSchedule(
		input: RegisterAppScheduleInput & { actorId: string },
	) {
		return registerAppSchedule(this.host, input);
	}

	async listWork(options: WorkListOptions = {}) {
		return listWork(this.host, options);
	}

	async listOpenWork(
		options: { projectId?: string; query?: string } = {},
	): Promise<OpenWorkList> {
		return listOpenWork(this.host, options);
	}

	async workForChat(workItemId: string) {
		return workForChat(this.host, workItemId);
	}

	async getWork(workItemId: string): Promise<WorkItemDetail> {
		return getWork(this.host, workItemId);
	}

	async commentOnWork(input: { workItemId: string; body: string }) {
		return commentOnWork(this.host, input);
	}

	async acceptWork(input: { workItemId: string; doneWhen: string }) {
		return acceptWork(this.host, input);
	}

	async runnerHealth(projectId?: string): Promise<RunnerHealthReport> {
		return runnerHealth(this.host, projectId);
	}

	async factoryHealth(input: {
		factory?: string;
		runs?: number;
	}): Promise<FactoryHealthReport> {
		return factoryHealth(this.host, input);
	}

	async createWork(
		input: CreateWorkInput & { actorId: string },
		tracking?: { id: string; doneWhen: string },
	): Promise<WorkItemSummary> {
		return createWork(this.host, input, tracking);
	}

	async trackWork(id: string, draft: TrackWorkDraft, actorId: string) {
		return trackWork(this.host, id, draft, actorId);
	}

	async listRuns(): Promise<{
		runs: LiveRunSummary[];
		complete: boolean;
		limit: number;
	}> {
		return listRuns(this.host);
	}

	async listRunProjects() {
		return listRunProjects(this.host);
	}

	async startRun(input: StartRunInput) {
		return startRun(this.host, input, this.deps.requireRunOperator);
	}

	async readRun(input: { workItemId: string; afterSeq?: number }) {
		return readRun(this.host, input);
	}

	async sendRunMessage(input: {
		workItemId: string;
		message: string;
		interrupt?: boolean;
	}) {
		return sendRunMessage(this.host, input);
	}

	async stopRun(input: { workItemId: string }) {
		return stopRun(this.host, input);
	}
}
