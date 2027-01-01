import type { AppChangeOperations } from "./app-change-operations";
import type { TaskRepeat } from "@tedix/api-contract/utils/task-repeat";
/**
 * What the bindings read and write. The agent loop never sees a database;
 * it sees this port. Outputs use the activated workspace object; core
 * directories and Work use the shared database.
 */
import type {
	DiscardAppDraft,
	PublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	AppOperations,
	ListAppOperations,
	RunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutputContent,
	OsOutputContentInput,
} from "@tedix/api-contract/schemas/os-output-content";
import type {
	AllowAppReadInput,
	AppRuntimeReads,
	RegisterAppScheduleInput,
} from "@tedix/api-contract/schemas/os-app-runtime";
import type { WorkspaceFileText } from "@tedix/api-contract/utils/workspace-file-text";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";

export interface OutputSummary {
	id: string;
	kind: "document" | "sheet" | "presentation" | "video";
	title: string;
	status: "active" | "archived";
	revision: number;
	revisionId: string | null;
	updatedAt: string;
	folderPath: string | null;
	folderArchive?: { id: string; path: string };
	pinned: boolean;
	/** Set for a document kept to make others from. */
	savedAs?: "look" | "template";
}

export interface OutputVersion {
	revision: number;
	revisionId: string;
	savedAt: string;
	savedBy: string;
	note: string | null;
	versionName?: string;
	current: boolean;
}

export interface OutputDetail extends OutputSummary {
	content: OsOutputContent | null;
}

export interface AppSummary {
	id: string;
	name: string;
	description: string | null;
	status: string;
	updatedAt: string;
}

export interface AppCode {
	id: string;
	name: string;
	revision: number;
	revisionId: string;
	manifest: OsGadgetManifest;
	files: Record<string, string>;
	proposalId?: string;
	sequence?: number;
	/** Pending drafts outside this conversation; no source or proposal details. */
	otherDraftCount?: number;
}

/** A pending change to an app that this conversation did not make. */
export interface WaitingAppChange {
	appId: string;
	appName: string;
	proposalId: string;
	sequence: number;
	/** Where it was made, as a person would say it. */
	madeIn: "another chat" | "a skill run" | "a coding agent" | "Code";
	/** "approved" was accepted on its card but not published yet. */
	status: "waiting" | "approved";
	/** The app has a newer version than the one this change was made on. */
	outOfDate: boolean;
	/** Files the change adds, edits or removes, compared with its own starting version. */
	files: string[];
	/** What the change does: the lines it removes and adds in each place, against its own starting version. */
	edits: Array<{ path: string; removed: string[]; added: string[] }>;
	/** Some edits were left out to keep the list short; take the change over to see all of it. */
	editsTruncated: boolean;
	/** Files where the newer version edited the same lines, so taking it over needs those re-applied. Empty when it combines cleanly. */
	overlaps: string[];
	updatedAt: string;
}

/** A file the change and the newer app version both edited. */
export interface AppChangeConflict {
	path: string;
	/** The file as the change found it; absent when the change added it. */
	original?: string;
	/** The file as the change left it; absent when the change removed it. */
	changed?: string;
	/** The file in the current version; the draft keeps this text until you re-apply the change. */
	current?: string;
}

export interface TakenOverAppChange extends AppCode {
	proposalId: string;
	sequence: number;
	/** Files kept at the current version because both sides edited them. */
	conflicts: AppChangeConflict[];
}

export interface AppVersion {
	revision: number;
	revisionId: string;
	current: boolean;
	savedAt: string;
	savedBy: "person" | "agent" | "automation";
	/** What this version changed, as Version history shows it. */
	note: string | null;
}

export interface EditAppFilesInput {
	proposalId?: string;
	expectedSequence?: number;
	appId: string;
	expectedRevisionId: string;
	edits: Array<{ path: string; before?: string; after: string }>;
	/** Start the draft from this earlier revision's files instead; edits may then be empty. */
	restoreRevisionId?: string;
	/** Everything people can save, change or delete after this edit; omitted keeps the current list. */
	operations?: AppChangeOperations;
}

export interface CreateAppInput {
	name: string;
	description?: string;
	/** `server.js` and `client.js` are required; see the app file rules. */
	files: Record<string, string>;
	/** Files of this workspace the app may read: a name, then the file's id. */
	reads?: AppRuntimeReads;
	/** What people can save, change or delete in the app. */
	operations?: AppChangeOperations;
}

/** A new app with its first saved revision. */
export interface CreatedApp {
	id: string;
	name: string;
	revision: number;
	revisionId: string;
}

/**
 * One connected source as the agent sees it. It names no person and holds no
 * credential: whose account a personal source uses is never shown.
 */
export interface ResourceSummary {
	providerResourceId?: string;
	id: string;
	name: string;
	kind: string;
	status: string;
	/** The name apps use for this source; null when it has none. */
	slot: string | null;
	providerId: string;
	/** The service's display name, or its id when it has no entry. */
	service: string;
	/** Whose account reads it: each person's own, or one the organization shares. */
	connectionScope: "personal" | "organization";
	connectionInstanceId: string | null;
	/** What the source grants at the service; null when not recorded. */
	providerAccess: { canRead: boolean; canWrite: boolean } | null;
	/**
	 * Whether the person the turn acts for has the account this source needs.
	 * null for a source that needs no account.
	 */
	connectedForYou: boolean | null;
}

export interface WorkItemSummary {
	id: string;
	title: string;
	disposition: string;
	workKind: string;
	priority: string | null;
	projectId: string | null;
	project?: string | null;
	assignee?: string | null;
	updatedAt: string;
}

export interface WorkListOptions {
	disposition?: string;
	limit?: number;
	projectId?: string;
	/** Words the title contains, any case. */
	query?: string;
}

/**
 * Open Work (proposed or accepted), newest updated first, with an exact open
 * count for every project the list covers.
 */
export interface OpenWorkList {
	/**
	 * project: the one named. led_projects: every active project the
	 * answering tedi leads. linked_projects: the workspace's linked projects.
	 * active_projects: the organization's active projects.
	 */
	covers: "project" | "led_projects" | "linked_projects" | "active_projects";
	/**
	 * The open tasks added directly to this workspace, which items also holds
	 * wherever they are filed; null when this list does not search them.
	 */
	workspaceTasks: { open: number } | null;
	/** Sources this list did not search. Say so instead of reporting none. */
	notSearched: string[];
	items: Array<
		WorkItemSummary & { projectKey: string | null; projectName: string | null }
	>;
	projects: Array<{ id: string; key: string; name: string; open: number }>;
}

/** Fresh dispatcher reports and a bounded page of accepted Work. */
export interface RunnerHealthReport {
	observedAt: string;
	projectId: string | null;
	dispatcher: {
		runningLanes: number;
		inFlightJobs: number;
		lastAdmissionAt: string | null;
		lanes: Array<{
			executor: string;
			lane: string;
			inFlight: number;
			lastAdmissionAt: string | null;
			topReason: string | null;
			topReasonCount: number | null;
		}>;
	} | null;
	hasMoreWork: boolean;
	work: Array<{
		id: string;
		title: string;
		readiness: string;
		ready: boolean;
		running: boolean;
		reasons: string[];
		attemptNumber: number;
	}>;
}

export interface FactoryHealthReport {
	checkedAt: string;
	factories: Array<{
		slug: string;
		name: string;
		verdict: string;
		reason: string;
		ranToday: boolean;
		owner: string | null;
		cron: string | null;
		scheduleEnabled: boolean;
		lastFiredAt: string | null;
		nextFireAt: string | null;
		scheduleError: string | null;
		runs: Array<{
			runId: string;
			executionEpoch: number;
			status: string;
			trigger: string;
			today: boolean;
			firedAt: string | null;
			finishedAt: string | null;
			error: string | null;
			failedStep: string | null;
			delivered: number | null;
		}>;
	}>;
}

export interface LiveRunSummary {
	workItemId: string;
	title: string;
	projectId: string | null;
	project: string | null;
	executor: string;
	requestedExecutor: string | null;
	actualExecutor: { type: string; id: string };
	attemptId: string;
	executorSessionId: string | null;
	externalSessionKey: string | null;
	verifiedHarness: { name: string; version: string } | null;
	expiresAt: string | null;
	/** The Attempt's state: queued, running, waiting or retrying. */
	state: string;
	startedAt: string;
	minutesRunning: number;
	lastHeartbeatAt: string;
	lastStep: { at: string; kind: string; text: string } | null;
	startedInThisChat: boolean;
	/** Whether the person who sent this message may send it a follow-up or stop it. */
	canSteer: boolean;
	url: string;
}

export interface WorkItemDetail extends WorkItemSummary {
	version?: number;
	handedInAt?: string | null;
	description: string | null;
	project: string | null;
	executor: string | null;
	accountableOwner: string | null;
	dispatchState: string | null;
	holdReason: string | null;
	holdNote: string | null;
	steward: string | null;
	tediNames: Record<string, string>;
	evidence: Array<{
		id: string;
		attemptId: string | null;
		claimKey: string;
		kind: string;
		uri: string;
		label: string | null;
		disposition: string;
	}>;
	moreEvidence: boolean;
	latestRun: {
		id: string;
		state: string;
		outcome: string | null;
		executor: string;
		session: string | null;
		expiresAt: string | null;
		hasLiveLease: boolean;
		report: string | null;
	} | null;
	taskFiles: import("@tedix/api-contract/schemas/task-files").TaskFile[];
	taskFilesNextOffset: number | null;
	comments: Array<{
		id: string;
		fileIds: string[];
		author: string;
		createdAt: string;
		sourceAuthor?: string | null;
		sourceDate?: string | null;
		body: string;
	}>;
	url: string;
}

export interface CreateWorkInput {
	title: string;
	description?: string;
	/** Use an explicitly requested project or the workspace's single linked project. */
	projectId?: string;
	/** Exact name requested by the sender, or "you" for the answering tedi. */
	assigneeTedi?: string;
	/** Canonical executor ID pinned when this create is staged. */
	assigneeTediId?: string;
	/** A Work kind such as "coding", "research" or "document"; default "other". */
	workKind?: string;
	/** One of WORK_ITEM_PRIORITY_VALUES; default "normal". */
	priority?: string;
	/** The person who asked does it. */
	forMe?: boolean;
	/** YYYY-MM-DD. */
	dueDate?: string;
	/** Only for a task a person does; dueDate is its first day. */
	repeats?: TaskRepeat;
}

export type StartRunInput = StartWorkspaceRun;

export interface WorkspaceSnapshot {
	id: string;
	name: string;
	description: string | null;
	organizationId: string;
	projectIds: string[];
}

export interface WorkspaceRunPort {
	/** Refuses a change to Work, a project or a factory this chat cannot reach. */
	checkWorkAction(
		action: import("@tedix/api-contract/schemas/workspace-work-action").WorkspaceWorkAction,
	): Promise<void>;
	/** The projects the person who sent the turn may start a run in. */
	listRunProjects(): Promise<
		Array<{ id: string; key: string; name: string; objectiveId: string | null }>
	>;
	/** The goals of the active areas this turn's Work reaches. */
	listGoals(): Promise<
		Array<{ projectId: string; area: string; goal: string }>
	>;
	startRun(input: StartRunInput): Promise<{
		kind: "agent_run";
		workItemId: string;
		title: string;
		executor: StartRunInput["executor"];
		url: string;
		/** When the run was asked for; its card counts the wait from here. */
		requestedAt: string;
		/** For the runner wake; not shown to the agent. */
		projectId: string;
	}>;
	readRun(input: { workItemId: string; afterSeq?: number }): Promise<{
		kind: "agent_run_steps";
		workItemId: string;
		live: boolean;
		steps: Array<{ seq: number; at: number; kind: string; text: string }>;
		messages: import("@tedix/api-contract/schemas/work-attempt-steps").WorkAttemptMessage[];
	}>;
	sendRunMessage(input: {
		workItemId: string;
		message: string;
		interrupt?: boolean;
	}): Promise<{
		kind: "agent_run_message";
		workItemId: string;
		messageId: string;
		delivery: "to_running_agent" | "when_run_starts";
		note: string;
	}>;
	stopRun(input: { workItemId: string }): Promise<{
		kind: "agent_run_stop";
		workItemId: string;
	}>;
	/** Runs in progress in the projects this turn's Work reaches. */
	listRuns(): Promise<{
		runs: LiveRunSummary[];
		complete: boolean;
		limit: number;
	}>;
	/** Scheduled factory runs with status and errors, for the factories this turn's Work reaches. */
	factoryHealth(input: {
		factory?: string;
		runs?: number;
	}): Promise<FactoryHealthReport>;
	runnerHealth(projectId?: string): Promise<RunnerHealthReport>;
	searchWorkContent(
		input: unknown,
	): ReturnType<typeof import("./data-port-work").searchWorkContent>;
	workInsights(
		input: unknown,
	): ReturnType<typeof import("./data-port-work").workInsights>;
	getWork(workItemId: string, fileOffset?: number): Promise<WorkItemDetail>;
	commentOnWork(input: { workItemId: string; body: string }): Promise<{
		id: string;
		workItemId: string;
	}>;
	acceptWork(input: {
		workItemId: string;
		doneWhen: string;
	}): Promise<WorkItemSummary>;
}

export interface WorkspaceDataPort {
	fileSourceStatus?(): Promise<
		import("@tedix/api-contract/schemas/workspace-file-standing").WorkspaceFileStanding[]
	>;
	workspace(): Promise<WorkspaceSnapshot>;
	listOutputs(options?: {
		kind?: OutputSummary["kind"];
		status?: OutputSummary["status"];
	}): Promise<OutputSummary[]>;
	getOutput(
		outputId: string,
		options?: { embedLookLogo?: boolean },
	): Promise<OutputDetail | null>;
	/** The content of one saved version; null when it cannot be read. */
	readStagedOutputBase(
		outputId: string,
		revision: number,
	): Promise<OsOutputContent | null>;
	/** Saved versions, newest first; null when the file cannot be read. */
	listOutputVersions(
		outputId: string,
		beforeRevision?: number,
		namedOnly?: boolean,
	): Promise<OutputVersion[] | null>;
	/** A readable file's title, without loading its content. */
	outputTitle(outputId: string): Promise<string | null>;
	/**
	 * The whole text kept beside an uploaded file of this workspace; null when
	 * none was kept. Callers first check that the file's document is readable.
	 */
	/** Read an authorized upload's original text or its retained conversion. */
	readFileText(file: {
		workspaceId: string;
		resourceId: string;
		chatOnly?: true;
	}): Promise<WorkspaceFileText | null>;
	createOutput(input: {
		title: string;
		content: OsOutputContentInput;
		actorId: string;
	}): Promise<OutputDetail>;
	reviseOutput(input: {
		outputId: string;
		content: OsOutputContentInput;
		expectedRevision: number;
		actorId: string;
		note?: string;
	}): Promise<OutputDetail>;
	listApps(options?: { status?: "active" | "archived" }): Promise<AppSummary[]>;
	getAppAccess(input: {
		appId: string;
	}): Promise<NonNullable<OsGadgetManifest["resourceGrants"]>>;
	getAppCode(input: { appId: string; revisionId?: string }): Promise<AppCode>;
	/** Saved versions of an app, newest first. */
	listAppVersions(input: { appId: string }): Promise<AppVersion[]>;
	editAppFiles(
		input: EditAppFilesInput & { actorId: string },
	): Promise<AppCode>;
	publishAppDraft(input: PublishAppDraft): Promise<CreatedApp>;
	/** Discards this conversation's own draft; nothing is published. */
	discardAppDraft(input: DiscardAppDraft): Promise<{ discarded: true }>;
	/** Pending changes to an app made outside this conversation. */
	listWaitingAppChanges(input: { appId?: string }): Promise<WaitingAppChange[]>;
	/** Moves one waiting change into this conversation's draft on the current version. */
	takeOverAppChange(input: {
		appId: string;
		proposalId: string;
		expectedSequence: number;
	}): Promise<TakenOverAppChange>;
	/** The steps an app declares, with their input shape and effect. */
	listAppOperations(input: ListAppOperations): Promise<AppOperations>;
	/** Runs one declared app step as the person who sent the turn. */
	runAppOperation(input: RunAppOperation): Promise<{ result: unknown }>;
	/** Checks a new app's name, files and the files it asks to read; saves nothing. */
	checkNewApp(input: CreateAppInput): Promise<void>;
	/** Creates an app in this workspace with revision 1. It may read only `reads`. */
	createApp(input: CreateAppInput & { actorId: string }): Promise<CreatedApp>;
	/** The titles of the files `reads` names, each active and in this workspace. */
	readableFileTitles(reads: unknown): Promise<string[]>;
	/** Lets an existing app read more files of this workspace, as a new revision. */
	allowAppRead(input: AllowAppReadInput & { actorId: string }): Promise<{
		id: string;
		name: string;
		revision: number;
		revisionId: string;
	}>;
	registerAppSchedule(
		input: RegisterAppScheduleInput & { actorId: string },
	): Promise<{ gadgetId: string; triggerId: string; name: string }>;
	listResources(): Promise<ResourceSummary[]>;
	/**
	 * Work this turn reaches: the linked projects, or every project of the
	 * organization when the person who sent it is the only one who can open
	 * the workspace.
	 */
	listWork(options?: WorkListOptions): Promise<WorkItemSummary[]>;
	/**
	 * The open board: one named project, or with none named every active
	 * project the answering tedi leads (in a workspace only the sender can
	 * open), else the linked projects.
	 */
	listOpenWork(options?: {
		projectId?: string;
		query?: string;
	}): Promise<OpenWorkList>;
	/** Files a proposed Work Item in a project linked to this workspace. */
	createWork(
		input: CreateWorkInput & { actorId: string },
	): Promise<WorkItemSummary>;
}
