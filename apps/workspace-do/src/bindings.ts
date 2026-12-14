import type {
	WorkspaceFileAction,
	WorkspaceFileActionResult,
} from "@tedix/api-contract/schemas/workspace-file-action";
import {
	GUEST_BROWSER_TOOLS,
	GUEST_CRON_TOOL,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { fileActionWrite, parseWorkspaceFileAction } from "./file-actions";
import { findToolImages, type ToolImage } from "./tool-images";
import type { AvailableWorkspaceConnection } from "@tedix/api-contract/schemas/workspace-available-connections";
/**
 * The objects the sandbox `env` exposes. Each is a plain object over the
 * data port, then wrapped with `wrapBinding`, so every call is checked,
 * executed and written to the change record exactly as a gateway tool call
 * would be. Nothing here knows about the model or the Durable Object.
 */
import type {
	DiscardAppDraft,
	PublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	ListAppOperations,
	RunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import type {
	AccountabilityAdapter,
	Actor,
	ChangeRecord,
	ComplianceAdapter,
	RevisionRef,
	Source,
	UndoPlan,
} from "@tedix/agent-governance/types";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import {
	OsOutputContentInputSchema,
	type OsOutputContentInput,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	type WorkspaceChatDriveInput,
	type WorkspaceChatDriveResult,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { applyDocumentBlockPatch } from "@tedix/api-contract/utils/document-patch";
import type {
	AllowAppReadInput,
	RegisterAppScheduleInput,
} from "@tedix/api-contract/schemas/os-app-runtime";
import type { TrackWorkDraft } from "@tedix/api-contract/schemas/workspace-work-chat";
import {
	WorkspaceWorkAnswerSchema,
	WorkspaceWorkInboxPageSchema,
	type WorkspaceWorkInboxInput,
} from "@tedix/api-contract/schemas/workspace-work-inbox";
import type { BindingName } from "./declarations";
import type { FileReference } from "./attachments";
import { buildMemoryBinding } from "./memory-binding";
import type { SqlMemoryAdapter } from "./memory-adapter";
import {
	FILE_TEXT_PART_CHARS,
	encodedLength,
	fileTextLines,
	fileTextUnavailable,
	matchChars,
	matchExcerpt,
	readTextPart,
	searchTextLines,
} from "./file-text";
import { buildSheetBinding } from "./sheet-binding";
import { buildPresentationBinding } from "./presentation-bindings";
import { buildView, type ShownView } from "./views";
import { approvalDomain, checkWebUrl, type WebPort } from "./web";
import type { workspaceAccounts } from "./accounts";
import { ACCOUNTS_UNAVAILABLE } from "./prompt";
import {
	isMachineCommandControl,
	isMachineWriteTool,
} from "@tedix/api-contract/schemas/machines";
import { MACHINE_UNAVAILABLE, type workspaceMachine } from "./machine";
import {
	COMMAND_READ_RESOURCE,
	COMPUTER_READ_RESOURCE,
	MACHINE_WRITE_RESOURCE,
	TEDI_TOOL_RESOURCE,
	toolAlwaysAsks,
	tediSchedulerAction,
} from "./approval-modes";
import { isReadOnlyCommand } from "./read-only-commands";
import type { ReadOnlyCommandPattern } from "@tedix/api-contract/schemas/workspace-agent-access";
import { PERSON_UNAVAILABLE, type workspacePerson } from "./person";
import { TEDI_UNAVAILABLE, type workspaceTedi } from "./tedi";
import { CHAT_UNAVAILABLE, MOVE_UNAVAILABLE, type workspaceChat } from "./chat";
import type { chatSchedules } from "./chat-schedules";
import type {
	CreateAppInput,
	CreateWorkInput,
	OutputDetail,
	OutputSummary,
	WorkListOptions,
	WorkspaceDataPort,
	WorkspaceRunPort,
} from "./data-port";

export interface BindingDeps {
	data: WorkspaceDataPort;
	fileAction?: (
		action: WorkspaceFileAction,
	) => Promise<WorkspaceFileActionResult>;
	chatFile?: (resourceId: string) => Promise<{
		resourceId: string;
		workspaceId: string;
		filename: string;
	} | null>;
	viewOutputImage?: (outputId: string, file: FileReference) => Promise<void>;
	screenshotLink?: (attachmentId: string) => Promise<string>;
	runs?: WorkspaceRunPort;
	linkWork?: (workItemId: string) => Promise<{ workItemId: string }>;
	offerWork?: (draft: TrackWorkDraft) => { offerId: string };
	compliance: ComplianceAdapter;
	accountability: AccountabilityAdapter;
	memory?: SqlMemoryAdapter;
	actor: Actor;
	source: Source;
	onRecorded?: (record: ChangeRecord) => void;
	/** Puts a view in the running turn's answer; throws past the turn's limit. */
	showView?: (view: ShownView) => void;
	/** Shows pictures an app step returned in the running turn's answer; absent outside a chat turn. */
	showToolImages?: (images: ToolImage[]) => void;
	/** The workspace organization's gateway app, which serves its views. */
	viewAppSlug?: () => Promise<string>;
	/** Web page reads for the running conversation; absent outside a chat turn. */
	web?: WebPort;
	/** Shows a "Connect" card in the running turn's answer; absent outside a chat turn. */
	requestConnection?: (request: ConnectionRequest) => void;
	/** The sender's connection inventory, read at most once per turn. */
	availableConnections?: () => Promise<AvailableWorkspaceConnection[]>;
	requestLink?: (request: {
		connections: AvailableWorkspaceConnection[];
		reason: string;
	}) => void;
	scheduleRegistered?: (run: {
		gadgetId: string;
		triggerId: string;
		name: string;
	}) => void;
	accounts?: ReturnType<typeof workspaceAccounts>;
	drive?: (
		request: WorkspaceChatDriveInput["request"],
	) => Promise<WorkspaceChatDriveResult>;
	accountActor?: Actor;
	/** Absent unless a signed-in person sent the turn themself. */
	machine?: ReturnType<typeof workspaceMachine>;
	/** Why `machine` is absent, when it is not the default reason. */
	machineUnavailable?: string;
	/** Other people can open the workspace: a computer read waits for the sender. */
	computerReadsAsk?: boolean;
	/**
	 * Command shapes that only read. Set only on a turn the signed-in person
	 * sent in a workspace nobody else can open; a matching command on their
	 * own computer then counts as a read.
	 */
	readOnlyCommands?: readonly ReadOnlyCommandPattern[];
	/** The turn runs in Read only: nothing that changes anything runs. */
	readOnly?: boolean;
	/** Absent unless a signed-in person sent the turn themself. */
	person?: ReturnType<typeof workspacePerson>;
	workInbox?: (request: WorkspaceWorkInboxInput) => Promise<unknown>;
	workInboxSender?: Pick<
		WorkspaceWorkInboxInput,
		"organizationId" | "workspaceId" | "senderSubject"
	>;
	/** Absent unless a signed-in person sent the turn to a guest tedi. */
	tedi?: ReturnType<typeof workspaceTedi>;
	/** The exact browser call being replayed after its chat card was approved. */
	browserApprovalId?: string;
	/** Absent unless a signed-in person sent the turn and it was not handed over. */
	chat?: ReturnType<typeof workspaceChat>;
	/** Absent unless a person sent the turn straight to the workspace agent. */
	chatSchedules?: ReturnType<typeof chatSchedules>;
}

/** What the chat needs to show a "Connect" card. It names no person. */
export interface ConnectionRequest {
	resourceId: string;
	resourceName: string;
	providerId: string;
	service: string;
	connectionScope: "personal" | "organization";
	reason?: string;
	reconnect?: true;
	connectionInstanceId?: string;
}

/** The longest reason shown on a "Connect" card. */
export const CONNECTION_REASON_MAX_CHARS = 240;

function revisionRef(output: OutputSummary | OutputDetail | null | undefined) {
	return output?.revisionId ? { revisionId: output.revisionId } : undefined;
}

export function buildWorkspaceBindings(
	deps: BindingDeps,
): Record<BindingName, object> {
	const common = {
		compliance: deps.compliance,
		accountability: deps.accountability,
		actor: deps.actor,
		source: deps.source,
		onRecorded: deps.onRecorded,
	};
	const data = deps.data;
	const fileAction =
		(binding: "outputs" | "apps" | "resources", method: string) =>
		(input: unknown) => {
			if (!deps.fileAction)
				throw new Error(
					"A person must send the turn to change workspace files, apps or resources",
				);
			return deps.fileAction(parseWorkspaceFileAction(binding, method, input));
		};

	// The lines of an uploaded file's text, or the reason it has none.
	const fileText = async (input: { outputId?: unknown }) => {
		if (typeof input?.outputId !== "string" || !input.outputId)
			throw new Error("Name the file by its outputId");
		const output = await data.getOutput(input.outputId);
		const chatFile = output?.content
			? null
			: await deps.chatFile?.(input.outputId);
		if (!output?.content && !chatFile)
			throw new Error("File not found or unavailable");
		const file = chatFile
			? {
					workspaceId: chatFile.workspaceId,
					resourceId: chatFile.resourceId,
					chatOnly: true as const,
				}
			: output?.content?.kind === "document"
				? output.content.file
				: undefined;
		if (!file)
			throw new Error(
				"This is not an uploaded file. Read it with env.outputs.get(outputId).",
			);
		const content = await data.readFileText(file);
		const named = {
			outputId: input.outputId,
			title: output?.title ?? chatFile?.filename ?? input.outputId,
		};
		return content?.status === "text"
			? { named, lines: fileTextLines(content.text) }
			: { named, reason: fileTextUnavailable(content) };
	};
	const outputs = {
		rename: fileAction("outputs", "rename"),
		archive: fileAction("outputs", "archive"),
		restore: fileAction("outputs", "restore"),
		move: fileAction("outputs", "move"),
		duplicate: fileAction("outputs", "duplicate"),
		list: (options?: {
			kind?: OutputSummary["kind"];
			status?: OutputSummary["status"];
		}) => data.listOutputs(options),
		get: (outputId: string) => data.getOutput(outputId),
		viewImage: async (input: { outputId: string }) => {
			if (typeof input?.outputId !== "string" || !input.outputId)
				throw new Error("Name the image by its outputId");
			if (!deps.viewOutputImage)
				throw new Error(
					"Output images can only be viewed during a chat code run",
				);
			const output = await data.getOutput(input.outputId);
			if (output?.status !== "active")
				throw new Error("Output not found or unavailable");
			const file = output.content?.kind === "document" && output.content.file;
			if (!file) throw new Error("This Output is not an uploaded image");
			await deps.viewOutputImage(output.id, file);
			return { outputId: output.id, title: output.title };
		},
		readFileText: async (input: {
			outputId: string;
			startLine?: number;
			lineCount?: number;
			startChar?: number;
		}) => {
			const file = await fileText(input);
			if (!file.lines)
				return { readable: false as const, ...file.named, reason: file.reason };
			return {
				readable: true as const,
				...file.named,
				...readTextPart(file.lines, input, FILE_TEXT_PART_CHARS, encodedLength),
			};
		},
		searchFileText: async (input: {
			outputId: string;
			query: string;
			startLine?: number;
		}) => {
			const file = await fileText(input);
			if (!file.lines)
				return { readable: false as const, ...file.named, reason: file.reason };
			return {
				readable: true as const,
				...file.named,
				...searchTextLines(file.lines, input),
			};
		},
		create: (input: { title: string; content: OsOutputContentInput }) =>
			data.createOutput({ ...input, actorId: deps.actor.id }),
		revise: (input: {
			outputId: string;
			content: OsOutputContentInput;
			expectedRevision: number;
			note?: string;
		}) => data.reviseOutput({ ...input, actorId: deps.actor.id }),
	};
	const readDocument = async (input: { outputId: string }) => {
		const output = await data.getOutput(input.outputId);
		if (!output || output.content?.kind !== "document")
			throw new Error("Document not found or unavailable");
		return { ...output, content: output.content };
	};
	const documents = {
		read: readDocument,
		replace: async (input: {
			outputId: string;
			expectedRevision: number;
			content: unknown;
		}) => {
			await readDocument(input);
			const content = canonicalizeOutputContent(
				OsOutputContentInputSchema.parse(input.content),
			);
			if (content.kind !== "document")
				throw new Error("Expected document content");
			return data.reviseOutput({
				outputId: input.outputId,
				expectedRevision: input.expectedRevision,
				content,
				actorId: deps.actor.id,
			});
		},
		edit: async (input: {
			outputId: string;
			expectedRevision: number;
			ops: unknown;
		}) => {
			const output = await readDocument(input);
			return data.reviseOutput({
				outputId: input.outputId,
				expectedRevision: input.expectedRevision,
				content: applyDocumentBlockPatch(output.content, input.ops),
				actorId: deps.actor.id,
			});
		},
	};
	const documentWrite = {
		riskTier: "bounded_write" as const,
		blastRadius: "single_resource" as const,
		before: async (args: unknown[]) =>
			revisionRef(
				await data.getOutput((args[0] as { outputId: string }).outputId),
			),
		after: async (_args: unknown[], result: unknown) =>
			revisionRef(result as OutputDetail),
		undo: (
			_args: unknown[],
			_result: unknown,
			before?: RevisionRef,
		): UndoPlan | undefined =>
			before ? { kind: "rollback_revision", toRevision: before } : undefined,
	};
	// App creation and file read grants are bounded workspace changes. Validate
	// the app and file access before asking for approval or applying the change.
	const appCreateGate = wrapBinding(
		{
			create: (input: CreateAppInput) =>
				data.createApp({ ...input, actorId: deps.actor.id }),
			allowRead: (input: AllowAppReadInput) =>
				data.allowAppRead({ ...input, actorId: deps.actor.id }),
		},
		{
			...common,
			resource: "app",
			methods: {
				create: { riskTier: "bounded_write", blastRadius: "single_resource" },
				allowRead: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		},
	);
	// An app step's effect is known only once its declaration is read, so a
	// step that only reads runs, and any other follows the approval mode.
	// Pictures a step returns are shown under the answer; the model still gets the result.
	const runAppStep = async (input: RunAppOperation) => {
		const run = await data.runAppOperation(input);
		const images = findToolImages(run?.result);
		if (images.length) deps.showToolImages?.(images);
		return run;
	};
	const appStepGate = wrapBinding(
		{
			read: runAppStep,
			write: runAppStep,
		},
		{
			...common,
			resource: "app_operation",
			methods: {
				read: { riskTier: "read", blastRadius: "none" },
				write: { riskTier: "bounded_write", blastRadius: "single_resource" },
			},
		},
	);
	const apps = {
		rename: fileAction("apps", "rename"),
		archive: fileAction("apps", "archive"),
		restore: fileAction("apps", "restore"),
		list: (options?: { status?: "active" | "archived" }) =>
			data.listApps(options),
		operations: (input: ListAppOperations) => data.listAppOperations(input),
		run: async (input: RunAppOperation) => {
			const { operations } = await data.listAppOperations({
				appId: input?.appId,
			});
			const step = operations.find((item) => item.name === input?.name);
			if (!step)
				throw new Error(
					"This app has no such step. Call apps.operations({ appId }) for its steps.",
				);
			return step.effect === "read"
				? appStepGate.read(input)
				: appStepGate.write(input);
		},
		create: async (input: CreateAppInput) => {
			await data.checkNewApp(input);
			return appCreateGate.create(input);
		},
		allowRead: async (input: AllowAppReadInput) => {
			if (!(await data.readableFileTitles(input?.reads)).length)
				throw new Error("Name the files in reads: { name: outputId }");
			return appCreateGate.allowRead(input);
		},
		registerSchedule: async (input: RegisterAppScheduleInput) => {
			const run = await data.registerAppSchedule({
				...input,
				actorId: deps.actor.id,
			});
			deps.scheduleRegistered?.(run);
			return {
				...run,
				enabled: false,
				message: "The schedule is off until a person turns it on.",
			};
		},
		access: (input: { appId: string }) => data.getAppAccess(input),
		getCode: (input: { appId: string; revisionId?: string }) =>
			data.getAppCode(input),
		versions: (input: { appId: string }) => data.listAppVersions(input),
		readFile: async (input: { appId: string; path: string }) => {
			const app = await data.getAppCode({ appId: input.appId });
			if (!Object.hasOwn(app.files, input.path))
				throw new Error("App file not found");
			return {
				appId: app.id,
				path: input.path,
				revisionId: app.revisionId,
				proposalId: app.proposalId,
				sequence: app.sequence,
				otherDraftCount: app.otherDraftCount,
				content: app.files[input.path],
			};
		},
		grep: async (input: { appId: string; query: string; offset?: number }) => {
			if (typeof input.query !== "string" || !input.query)
				throw new Error("A search needs text");
			const offset = input.offset ?? 0;
			if (!Number.isSafeInteger(offset) || offset < 0)
				throw new Error("offset must be a nonnegative whole number");
			const app = await data.getAppCode({ appId: input.appId });
			const matches: Array<{ path: string; line: number; text: string }> = [];
			const page = {
				revisionId: app.revisionId,
				otherDraftCount: app.otherDraftCount,
				matches,
			};
			let remaining = FILE_TEXT_PART_CHARS;
			let seen = 0;
			for (const [path, text] of Object.entries(app.files)) {
				for (const [line, value] of text.split("\n").entries()) {
					const at = value.indexOf(input.query);
					if (at < 0) continue;
					if (seen++ < offset) continue;
					const match = {
						path,
						line: line + 1,
						text: matchExcerpt(value, at, input.query.length, 2000),
					};
					remaining -= matchChars(match);
					if (remaining < 0 || matches.length === 200)
						return {
							...page,
							truncated: true,
							nextOffset: offset + matches.length,
						};
					matches.push(match);
				}
			}
			return { ...page, truncated: false, nextOffset: null };
		},
		publishDraft: (input: PublishAppDraft) => data.publishAppDraft(input),
		discardDraft: (input: DiscardAppDraft) => data.discardAppDraft(input),
		waitingChanges: (input?: { appId?: string }) =>
			data.listWaitingAppChanges(input ?? {}),
		takeOver: (input: {
			appId: string;
			proposalId: string;
			expectedSequence: number;
		}) => data.takeOverAppChange(input),
		editFile: (input: {
			appId: string;
			path: string;
			expectedRevisionId: string;
			proposalId?: string;
			expectedSequence?: number;
			before: string;
			after: string;
		}) =>
			data.editAppFiles({
				appId: input.appId,
				expectedRevisionId: input.expectedRevisionId,
				proposalId: input.proposalId,
				expectedSequence: input.expectedSequence,
				edits: [{ path: input.path, before: input.before, after: input.after }],
				actorId: deps.actor.id,
			}),
		writeFile: (input: {
			appId: string;
			path: string;
			expectedRevisionId: string;
			proposalId?: string;
			expectedSequence?: number;
			content: string;
		}) =>
			data.editAppFiles({
				appId: input.appId,
				expectedRevisionId: input.expectedRevisionId,
				proposalId: input.proposalId,
				expectedSequence: input.expectedSequence,
				edits: [{ path: input.path, after: input.content }],
				actorId: deps.actor.id,
			}),
		restoreVersion: (input: {
			appId: string;
			revisionId: string;
			expectedRevisionId: string;
			proposalId?: string;
			expectedSequence?: number;
		}) =>
			data.editAppFiles({
				appId: input.appId,
				expectedRevisionId: input.expectedRevisionId,
				proposalId: input.proposalId,
				expectedSequence: input.expectedSequence,
				edits: [],
				restoreRevisionId: input.revisionId,
				actorId: deps.actor.id,
			}),
	};
	const available = async () => {
		if (!deps.availableConnections)
			throw new Error(
				"Connection discovery is available only in a turn the person sent",
			);
		const [connections, linked] = await Promise.all([
			deps.availableConnections(),
			data.listResources(),
		]);
		return connections.filter(
			(connection) =>
				(connection.connectedForYou !== false ||
					connection.connectionInstanceId) &&
				!linked.some(
					(source) =>
						source.status === "active" &&
						source.providerId === connection.providerId &&
						source.connectionScope === connection.connectionScope &&
						(source.providerResourceId === connection.id ||
							(connection.connectionInstanceId
								? source.connectionInstanceId ===
									connection.connectionInstanceId
								: !source.connectionInstanceId)),
				),
		);
	};
	function readDrive(request: WorkspaceChatDriveInput["request"]) {
		return (deps.drive ?? accountsUnavailable)(request).then((response) => {
			if (response.status === "refused") throw new Error(response.message);
			return response.result;
		});
	}
	type DriveArgs<Operation> = Extract<
		WorkspaceChatDriveInput["request"],
		{ operation: Operation }
	>["args"];
	const resources = {
		rename: fileAction("resources", "rename"),
		remove: fileAction("resources", "remove"),
		setWorkspaceIcon: fileAction("resources", "setWorkspaceIcon"),
		list: () => data.listResources(),
		listDriveFiles: (args: DriveArgs<"list">) =>
			readDrive({ operation: "list", args }),
		readDriveFile: (args: DriveArgs<"read">) =>
			readDrive({ operation: "read", args }),
		available,
		requestLink: async (input: { connections: string[]; reason: string }) => {
			if (
				!Array.isArray(input?.connections) ||
				!input.connections.length ||
				input.connections.length > 50 ||
				input.connections.some((id) => typeof id !== "string")
			)
				throw new Error(
					"Choose up to 50 connection ids from env.resources.available()",
				);
			if (typeof input.reason !== "string" || !input.reason.trim())
				throw new Error(
					"Explain why these connections are needed in one sentence",
				);
			if (!deps.requestLink)
				throw new Error("Connections can be proposed only in a chat turn");
			const choices = await available();
			const connections = [...new Set(input.connections)].map((id) => {
				const connection = choices.find((choice) => choice.id === id);
				if (!connection?.connectedForYou)
					throw new Error(
						"Choose a connected account from env.resources.available()",
					);
				return connection;
			});
			deps.requestLink({
				connections,
				reason: input.reason.trim().slice(0, CONNECTION_REASON_MAX_CHARS),
			});
			return {
				requested: true,
				message:
					"The chat shows one card with the proposed connections. Nothing is added until the person clicks Add to workspace. The next turn can see added sources in env.resources.list().",
			};
		},
		// Changes nothing: it only puts a card in the chat. A request that
		// cannot lead anywhere shows no card and says what to do instead.
		requestConnection: async (input: {
			resourceId?: unknown;
			providerId?: unknown;
			connectionScope?: "personal" | "organization";
			reason?: unknown;
		}) => {
			if (typeof input?.resourceId !== "string" || !input.resourceId) {
				if (typeof input?.providerId !== "string" || !input.providerId)
					throw new Error(
						"Name the source by its resourceId or the service by providerId",
					);
				if (!deps.availableConnections || !deps.requestConnection)
					throw new Error(
						"A connection can be asked for only in a chat turn the person sent",
					);
				const choices = (await deps.availableConnections()).filter(
					(choice) => choice.providerId === input.providerId,
				);
				const connection = choices.find(
					(choice) =>
						choice.providerId === input.providerId &&
						(!input.connectionScope ||
							choice.connectionScope === input.connectionScope),
				);
				if (!connection)
					throw new Error("This provider or connection scope is unavailable");
				if (
					choices.some(
						(choice) =>
							choice.providerId === connection.providerId &&
							choice.connectionScope === connection.connectionScope &&
							choice.connectedForYou,
					)
				)
					return {
						requested: false,
						message:
							"That service is already connected. Use env.resources.available() and propose linking its account.",
					};
				deps.requestConnection({
					resourceId: `provider:${connection.id}`,
					resourceName: connection.service,
					providerId: connection.providerId,
					service: connection.service,
					connectionScope: connection.connectionScope,
					...(typeof input.reason === "string"
						? {
								reason: input.reason
									.trim()
									.slice(0, CONNECTION_REASON_MAX_CHARS),
							}
						: {}),
				});
				return {
					requested: true,
					message:
						"The chat shows a Connect card. Sign-in and consent belong to the person.",
				};
			}
			const resource = (await data.listResources()).find(
				(item) => item.id === input.resourceId,
			);
			if (!resource)
				throw new Error(
					"No connected source has that id. List them with env.resources.list().",
				);
			if (resource.connectedForYou === null)
				return {
					requested: false as const,
					message: `${resource.name} needs no account, so there is nothing to connect.`,
				};
			if (resource.connectedForYou)
				return {
					requested: false as const,
					message: `The ${resource.service} account for ${resource.name} is already connected.`,
				};
			if (!deps.requestConnection)
				throw new Error("A connection can be asked for only in a chat turn");
			const reason =
				typeof input.reason === "string"
					? input.reason.trim().slice(0, CONNECTION_REASON_MAX_CHARS)
					: "";
			deps.requestConnection({
				resourceId: resource.id,
				resourceName: resource.name,
				providerId: resource.providerId,
				service: resource.service,
				connectionScope: resource.connectionScope,
				...(reason ? { reason } : {}),
			});
			return {
				requested: true as const,
				message:
					resource.connectionScope === "personal"
						? `The chat now shows a "Connect ${resource.service}" card. Say in one sentence that the person can connect their own ${resource.service} account there. Do not ask again in this answer.`
						: `The chat now shows a "Connect ${resource.service}" card. Say in one sentence that an organization admin connects the shared ${resource.service} account there. Do not ask again in this answer.`,
			};
		},
	};
	const runPort = () => {
		if (!deps.runs)
			throw new Error("Coding runs are available in workspace chat");
		return deps.runs;
	};
	const work = {
		listInteractions: (page?: unknown) => {
			if (!deps.workInbox || !deps.workInboxSender)
				throw new Error(
					"Work requests are available only in your own private workspace.",
				);
			return deps.workInbox({
				...deps.workInboxSender,
				action: "list",
				page: WorkspaceWorkInboxPageSchema.parse(page ?? {}),
			});
		},
		respondInteraction: (answer: unknown) => {
			if (!deps.workInbox || !deps.workInboxSender)
				throw new Error(
					"Work requests are available only in your own private workspace.",
				);
			return deps.workInbox({
				...deps.workInboxSender,
				action: "answer",
				answer: WorkspaceWorkAnswerSchema.parse(answer),
			});
		},
		list: (options?: WorkListOptions) =>
			data.listWork({
				disposition: options?.disposition,
				limit: options?.limit,
				projectId: options?.projectId,
				query: options?.query,
			}),
		listOpen: (options?: { projectId?: string; query?: string }) =>
			data.listOpenWork({
				projectId: options?.projectId,
				query: options?.query,
			}),
		get: (workItemId: string) => runPort().getWork(workItemId),
		link: (workItemId: string) => {
			if (!deps.linkWork)
				throw new Error("Work links are available in workspace chat");
			return deps.linkWork(workItemId);
		},
		offer: (draft: TrackWorkDraft) => {
			if (!deps.offerWork)
				throw new Error("Work offers are available in workspace chat");
			return deps.offerWork(draft);
		},
		comment: (input: { workItemId: string; body: string }) =>
			runPort().commentOnWork(input),
		accept: (input: { workItemId: string; doneWhen: string }) =>
			runPort().acceptWork(input),
		runs: () => runPort().listRuns(),
		runnerHealth: (input?: { projectId?: string }) =>
			runPort().runnerHealth(input?.projectId),
		factoryHealth: (input?: { factory?: string; runs?: number }) =>
			runPort().factoryHealth(input ?? {}),
		create: async ({
			screenshotIds,
			...input
		}: CreateWorkInput & { screenshotIds?: string[] }) => {
			if (screenshotIds !== undefined) {
				if (
					!Array.isArray(screenshotIds) ||
					screenshotIds.length > 5 ||
					screenshotIds.some(
						(id) => typeof id !== "string" || id.length > 200,
					) ||
					!deps.screenshotLink
				)
					throw new Error(
						"Provide up to five screenshot attachment IDs from this chat",
					);
				const links = await Promise.all(
					[...new Set(screenshotIds)].map(deps.screenshotLink),
				);
				if (links.length)
					input.description = [input.description?.trim(), links.join("\n")]
						.filter(Boolean)
						.join("\n\n");
			}
			return data.createWork({ ...input, actorId: deps.actor.id });
		},
		listProjects: () => runPort().listRunProjects(),
		startRun: async (input: Parameters<WorkspaceRunPort["startRun"]>[0]) => {
			const { projectId, ...run } = await runPort().startRun(input);
			await deps.machine?.wakeRunner({
				workItemId: run.workItemId,
				projectId,
				executor: run.executor,
			});
			return run;
		},
		readRun: (input: Parameters<WorkspaceRunPort["readRun"]>[0]) =>
			runPort().readRun(input),
		sendRunMessage: (
			input: Parameters<WorkspaceRunPort["sendRunMessage"]>[0],
		) => runPort().sendRunMessage(input),
		stopRun: (input: Parameters<WorkspaceRunPort["stopRun"]>[0]) =>
			runPort().stopRun(input),
	};

	// The first page from a domain in a conversation holds for approval. The
	// gate's arguments name only the conversation and domain, so one approval
	// covers that domain for the rest of the conversation.
	const webGate = wrapBinding(
		{
			fetch: (grant: { conversationId: string; domain: string }) => {
				deps.web?.allowDomain(grant.domain);
				return { domain: grant.domain, allowed: true as const };
			},
		},
		{
			...common,
			resource: "web_domain",
			methods: {
				fetch: {
					riskTier: "external_side_effect",
					blastRadius: "external_system",
				},
			},
		},
	);
	const web = {
		fetch: async (url: unknown) => {
			const port = deps.web;
			if (!port) throw new Error("Web pages can be read only in a chat turn");
			const domain = approvalDomain(checkWebUrl(url));
			if (!port.isDomainAllowed(domain))
				await webGate.fetch({ conversationId: port.conversationId, domain });
			return port.fetchPage(url as string);
		},
	};

	const machinePort = () => {
		if (!deps.machine)
			throw new Error(deps.machineUnavailable ?? MACHINE_UNAVAILABLE);
		return deps.machine;
	};
	type MachineCall = Parameters<ReturnType<typeof workspaceMachine>["call"]>[0];
	// Apply the chat mode to machine writes. The API applies the machine's own
	// rules as well.
	const machineWriteGate = wrapBinding(
		{ call: (input: MachineCall) => machinePort().call(input) },
		{
			...common,
			resource: MACHINE_WRITE_RESOURCE,
			methods: {
				call: {
					riskTier: "external_side_effect",
					blastRadius: "external_system",
				},
			},
		},
	);
	// Reading a computer waits for the sender where other people can open the
	// workspace; the approval mode decides it, like every other held call.
	const machineReadGate = wrapBinding(
		{ call: (input: MachineCall) => machinePort().call(input) },
		{
			...common,
			resource: COMPUTER_READ_RESOURCE,
			methods: { call: { riskTier: "read", blastRadius: "none" } },
		},
	);
	// A read-only command on the sender's own computer follows the approval
	// mode like any other read: it asks only under "Ask every time".
	const commandReadGate = wrapBinding(
		{ call: (input: MachineCall) => machinePort().call(input) },
		{
			...common,
			resource: COMMAND_READ_RESOURCE,
			methods: {
				call: {
					riskTier: "external_side_effect",
					blastRadius: "external_system",
				},
			},
		},
	);
	const commandOnlyReads = async (input: MachineCall) => {
		const command = (input?.input as { command?: unknown } | undefined)
			?.command;
		return (
			deps.readOnlyCommands !== undefined &&
			input?.tool === "run_command" &&
			typeof command === "string" &&
			isReadOnlyCommand(command, deps.readOnlyCommands) &&
			(await machinePort().isOwn(input.machine))
		);
	};
	const machine = {
		list: () => machinePort().list(),
		call: async (input: MachineCall) => {
			const port = machinePort();
			// The API checks that the original command belongs to this requester.
			if (isMachineCommandControl(input?.tool)) return port.call(input);
			const write =
				typeof input?.tool === "string" && isMachineWriteTool(input.tool);
			// A call that cannot run is refused here, before anyone is asked.
			if (write || deps.computerReadsAsk) await port.assertCanRun(input);
			if (write && (await commandOnlyReads(input)))
				return { ...(await commandReadGate.call(input)), ranAs: "read" };
			return write ? machineWriteGate.call(input) : machineReadGate.call(input);
		},
		read: (input: { callId?: unknown }) => machinePort().read(input),
	};

	const person = {
		memory: (input?: { query?: unknown; limit?: unknown }) => {
			if (!deps.person) throw new Error(PERSON_UNAVAILABLE);
			return deps.person.memory(input);
		},
	};

	const tediPort = () => {
		if (!deps.tedi) throw new Error(TEDI_UNAVAILABLE);
		return deps.tedi;
	};
	type TediCall = { tool?: unknown; args?: unknown };
	// The workspace gate holds calls that the tedi's browser policy requires
	// approval for, and still enforces the chat's rules for other tools.
	const tediWriteGate = wrapBinding(
		{
			call: async (input: TediCall) => {
				const result = await tediPort().call(input, deps.browserApprovalId);
				if (result.status === "browserApprovalRequired")
					throw new Error("This browser call needs its own chat approval.");
				return result;
			},
		},
		{
			...common,
			resource: TEDI_TOOL_RESOURCE,
			methods: {
				call: { riskTier: "bounded_write", blastRadius: "external_system" },
			},
		},
	);
	const tedi = {
		list: (input?: { query?: unknown }) => tediPort().list(input),
		describe: (input: { tool?: unknown }) => tediPort().describe(input),
		call: async (input: TediCall) => {
			const name = typeof input?.tool === "string" ? input.tool.trim() : "";
			if (GUEST_BROWSER_TOOLS.includes(name)) {
				if (deps.browserApprovalId || deps.readOnly)
					return tediWriteGate.call(input);
				const result = await tediPort().call(input);
				return result.status === "browserApprovalRequired"
					? tediWriteGate.call(input)
					: result;
			}
			if (name === GUEST_CRON_TOOL) {
				if (tediSchedulerAction(input) === "list")
					return tediPort().call(input);
				return tediWriteGate.call(input);
			}
			if (toolAlwaysAsks(name)) return tediWriteGate.call(input);
			if (!deps.readOnly) return tediPort().call(input);
			const tool = await tediPort()
				.describe(input)
				.catch(() => null);
			return tool?.readOnly
				? tediPort().call(input)
				: tediWriteGate.call(input);
		},
	};

	const chat = {
		remind: (input: unknown) => schedules().remind(input),
		scheduleTask: (input: unknown) => schedules().scheduleTask(input),
		listSchedules: () => schedules().listSchedules(),
		cancelSchedule: (input: unknown) => schedules().cancelSchedule(input),
		handTo: (input: { tedi?: unknown; message?: unknown }) => {
			if (!deps.chat) throw new Error(CHAT_UNAVAILABLE);
			return deps.chat.handTo(input);
		},
		destinations: (input?: { name?: string }) => {
			if (!deps.chat) throw new Error(MOVE_UNAVAILABLE);
			return deps.chat.destinations(input);
		},
		proposeMove: (input: { workspaceId?: unknown; reason?: unknown }) => {
			if (!deps.chat) throw new Error(MOVE_UNAVAILABLE);
			return deps.chat.proposeMove(input);
		},
	};

	function schedules() {
		if (!deps.chatSchedules)
			throw new Error(
				"Chat schedules need a message a signed-in person sent directly in this conversation.",
			);
		return deps.chatSchedules;
	}

	const views = {
		show: async (input: unknown) => {
			if (!deps.showView || !deps.viewAppSlug)
				throw new Error("Views need a running chat turn");
			const view = buildView(
				input,
				crypto.randomUUID(),
				await deps.viewAppSlug(),
			);
			deps.showView(view);
			return { viewId: view.viewId, shown: true as const };
		},
	};

	return {
		memory: buildMemoryBinding(deps),
		views: wrapBinding(views, {
			...common,
			resource: "view",
			methods: { show: { riskTier: "read", blastRadius: "none" } },
		}),
		sheets: buildSheetBinding(deps),
		presentations: buildPresentationBinding(deps),
		documents: wrapBinding(documents, {
			...common,
			resource: "output",
			methods: {
				read: { riskTier: "read", blastRadius: "none" },
				replace: documentWrite,
				edit: documentWrite,
			},
		}),
		outputs: wrapBinding(outputs, {
			...common,
			resource: "output",
			methods: {
				rename: fileActionWrite,
				archive: fileActionWrite,
				restore: fileActionWrite,
				move: fileActionWrite,
				duplicate: fileActionWrite,
				list: { riskTier: "read", blastRadius: "none" },
				get: { riskTier: "read", blastRadius: "none" },
				viewImage: { riskTier: "read", blastRadius: "none" },
				readFileText: { riskTier: "read", blastRadius: "none" },
				searchFileText: { riskTier: "read", blastRadius: "none" },
				create: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
					after: async (_args: unknown[], result: unknown) =>
						revisionRef(result as OutputDetail),
				},
				revise: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
					before: async (args: unknown[]) => {
						const input = args[0] as { outputId: string };
						return revisionRef(await data.getOutput(input.outputId));
					},
					after: async (_args: unknown[], result: unknown) =>
						revisionRef(result as OutputDetail),
					undo: (
						_args: unknown[],
						_result: unknown,
						before?: RevisionRef,
					): UndoPlan | undefined =>
						before
							? { kind: "rollback_revision", toRevision: before }
							: undefined,
				},
			},
		}),
		apps: wrapBinding(apps, {
			...common,
			resource: "app",
			methods: {
				rename: fileActionWrite,
				archive: fileActionWrite,
				restore: fileActionWrite,
				registerSchedule: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				list: { riskTier: "read", blastRadius: "none" },
				operations: { riskTier: "read", blastRadius: "none" },
				// The step lookup; running it is the gate above.
				run: { resource: "app_check", riskTier: "read", blastRadius: "none" },
				access: { riskTier: "read", blastRadius: "none" },
				getCode: { riskTier: "read", blastRadius: "none" },
				versions: { riskTier: "read", blastRadius: "none" },
				readFile: { riskTier: "read", blastRadius: "none" },
				grep: { riskTier: "read", blastRadius: "none" },
				waitingChanges: { riskTier: "read", blastRadius: "none" },
				// The name and source check; the save itself is the gate above.
				create: {
					resource: "app_check",
					riskTier: "read",
					blastRadius: "none",
				},
				allowRead: {
					resource: "app_check",
					riskTier: "read",
					blastRadius: "none",
				},
				publishDraft: {
					resource: "app_draft",
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				// File writes stage; publication has its own approval policy.
				editFile: {
					resource: "app_draft",
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				writeFile: {
					resource: "app_draft",
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				restoreVersion: {
					resource: "app_draft",
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				// Moves a waiting change into this chat's draft; publishing it is decided as usual.
				takeOver: {
					resource: "app_draft",
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				// Only this chat's own unpublished draft, at its person's request.
				discardDraft: {
					resource: "app_draft",
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		}),
		resources: wrapBinding(resources, {
			...common,
			resource: "resource",
			methods: {
				rename: fileActionWrite,
				remove: fileActionWrite,
				setWorkspaceIcon: fileActionWrite,
				list: { riskTier: "read", blastRadius: "none" },
				listDriveFiles: { riskTier: "read", blastRadius: "none" },
				readDriveFile: { riskTier: "read", blastRadius: "none" },
				available: { riskTier: "read", blastRadius: "none" },
				requestLink: { riskTier: "read", blastRadius: "none" },
				requestConnection: { riskTier: "read", blastRadius: "none" },
			},
		}),
		accounts: wrapBinding(
			deps.accounts ?? {
				list: accountsUnavailable,
				describe: accountsUnavailable,
				read: accountsUnavailable,
				write: accountsUnavailable,
			},
			{
				...common,
				actor: deps.accountActor ?? common.actor,
				resource: "connected_account",
				methods: {
					list: { riskTier: "read", blastRadius: "none" },
					describe: { riskTier: "read", blastRadius: "none" },
					read: { riskTier: "read", blastRadius: "none" },
					write: { riskTier: "bounded_write", blastRadius: "single_resource" },
				},
			},
		),
		web: wrapBinding(web, {
			...common,
			resource: "web",
			methods: { fetch: { riskTier: "read", blastRadius: "none" } },
		}),
		machine: wrapBinding(machine, {
			...common,
			resource: "machine",
			methods: {
				list: { riskTier: "read", blastRadius: "none" },
				// A read tool, or the check before the gate above holds a write.
				call: { riskTier: "read", blastRadius: "none" },
				read: { riskTier: "read", blastRadius: "none" },
			},
		}),
		person: wrapBinding(person, {
			...common,
			resource: "person",
			methods: { memory: { riskTier: "read", blastRadius: "none" } },
		}),
		// The tedi's own object and the gateway decide each call under the
		// tedi's identity; an approval they ask for is decided in Tedix.
		tedi: wrapBinding(tedi, {
			...common,
			resource: "tedi_tool",
			methods: {
				list: { riskTier: "read", blastRadius: "none" },
				describe: { riskTier: "read", blastRadius: "none" },
				call: { riskTier: "read", blastRadius: "none" },
			},
		}),
		chat: wrapBinding(chat, {
			...common,
			resource: "chat",
			methods: {
				remind: { riskTier: "bounded_write", blastRadius: "single_resource" },
				scheduleTask: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				listSchedules: { riskTier: "read", blastRadius: "none" },
				cancelSchedule: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				handTo: { riskTier: "read", blastRadius: "none" },
				destinations: { riskTier: "read", blastRadius: "none" },
				// Only puts a card in the chat; the person's click is what moves it.
				proposeMove: { riskTier: "read", blastRadius: "none" },
			},
		}),
		work: wrapBinding(work, {
			...common,
			resource: "work",
			methods: {
				listInteractions: { riskTier: "read", blastRadius: "none" },
				respondInteraction: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				list: { riskTier: "read", blastRadius: "none" },
				listOpen: { riskTier: "read", blastRadius: "none" },
				get: { riskTier: "read", blastRadius: "none" },
				link: { riskTier: "read", blastRadius: "none" },
				offer: { riskTier: "read", blastRadius: "none" },
				runs: { riskTier: "read", blastRadius: "none" },
				runnerHealth: { riskTier: "read", blastRadius: "none" },
				factoryHealth: { riskTier: "read", blastRadius: "none" },
				comment: { riskTier: "bounded_write", blastRadius: "single_resource" },
				accept: { riskTier: "bounded_write", blastRadius: "single_resource" },
				listProjects: { riskTier: "read", blastRadius: "none" },
				startRun: { riskTier: "bounded_write", blastRadius: "single_resource" },
				readRun: { riskTier: "read", blastRadius: "none" },
				sendRunMessage: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
				stopRun: { riskTier: "bounded_write", blastRadius: "single_resource" },
				create: { riskTier: "bounded_write", blastRadius: "single_resource" },
			},
		}),
	};
}

function accountsUnavailable(): never {
	throw new Error(ACCOUNTS_UNAVAILABLE);
}
