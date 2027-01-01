import { readWorkspaceFileStanding } from "@tedix/db/queries/workspace-feed/output-body-search";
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
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	type AllowAppReadInput,
	type RegisterAppScheduleInput,
} from "@tedix/api-contract/schemas/os-app-runtime";
import type { TrackWorkDraft } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkspaceWorkAction } from "@tedix/api-contract/schemas/workspace-work-action";
import type { WorkspaceOutputRevisionNotice } from "@tedix/api-contract/utils/workspace-room";
import {
	type OsOutputContent,
	type OsOutputContentInput,
	type OsOutputKind,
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
	listOutputVersions,
	getOutput,
	outputTitle,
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
import { listAppOperations, runAppOperation } from "./data-port-app-operations";
import {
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
	searchWorkContent,
	workInsights,
	workForChat,
	prepareChatTaskResult,
	getWork,
	openWorkFile,
	checkWorkAction,
	commentOnWork,
	acceptWork,
	createWork,
	newWork,
	trackWork,
} from "./data-port-work";
import { runnerHealth, factoryHealth } from "./data-port-work-health";
import {
	listRuns,
	listGoals,
	listRunProjects,
	startRun,
	readRun,
	sendRunMessage,
	stopRun,
} from "./data-port-runs";

import {
	describeAccount,
	listResources,
	workspace,
} from "./data-port-tenant-queries";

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
	excludedWorkProject?: (viewerRole: string) => Promise<string | undefined>;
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
	/**
	 * Tells everyone with the workspace open that a file has a new revision, and
	 * for a document everyone editing it, who may not have the workspace.
	 */
	notifyOutputRevision: (
		notice: WorkspaceOutputRevisionNotice,
		kind: OsOutputKind,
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
		return workspace(this.host);
	}

	async listResources(): Promise<ResourceSummary[]> {
		return listResources(this.host);
	}

	async describeAccount(resourceId: string) {
		return describeAccount(this.host, resourceId);
	}

	async readFileText(file: {
		workspaceId: string;
		resourceId: string;
		chatOnly?: true;
	}): Promise<WorkspaceFileText | null> {
		return readFileText(this.host, file);
	}

	async fileSourceStatus() {
		await this.deps.assertWorkspaceAuthority();
		return readWorkspaceFileStanding(this.deps.core, this.scope);
	}

	async listOutputs(options?: {
		kind?: OutputSummary["kind"];
		status?: OutputSummary["status"];
	}): Promise<OutputSummary[]> {
		return listOutputs(this.host, options);
	}

	async listOutputVersions(
		outputId: string,
		beforeRevision?: number,
		namedOnly?: boolean,
	) {
		return listOutputVersions(this.host, outputId, beforeRevision, namedOnly);
	}

	async getOutput(
		outputId: string,
		options?: { embedLookLogo?: boolean },
	): Promise<OutputDetail | null> {
		return getOutput(this.host, outputId, options);
	}

	async outputTitle(outputId: string): Promise<string | null> {
		return outputTitle(this.host, outputId);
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

	async prepareChatTaskResult(workItemId: string, expectedVersion?: number) {
		return prepareChatTaskResult(this.host, workItemId, expectedVersion);
	}

	async workInsights(input: unknown) {
		return workInsights(this.host, input);
	}

	async searchWorkContent(input: unknown) {
		return searchWorkContent(this.host, input);
	}

	async getWork(
		workItemId: string,
		fileOffset?: number,
	): Promise<WorkItemDetail> {
		return getWork(this.host, workItemId, fileOffset);
	}

	async openWorkFile(input: unknown, imageRoom: number) {
		return openWorkFile(this.host, input, imageRoom);
	}

	async checkWorkAction(action: WorkspaceWorkAction) {
		return checkWorkAction(this.host, action);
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

	/** Refuses an item that could not be filed, before the person is asked. */
	checkNewWork(input: CreateWorkInput) {
		return newWork(this.host, input);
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

	async listGoals() {
		return listGoals(this.host);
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
