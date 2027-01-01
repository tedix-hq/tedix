import { GUEST_SIGNED_IN_SITE_TOOL } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { inboxChangeLabel } from "./inbox-change-words";
import { isWorkspaceFileAction } from "./file-actions";
import { isConnectionChange, tediSchedulerAction } from "./approval-modes";
import { chatActionGate } from "./chat-actions";
import { fileVerb } from "./step-file";
import { teamActionLabel } from "./team";

/**
 * The tool a tedi called in plain words: `mail.search_messages` → "mail search
 * messages". The name is model-authored, so only letters and digits survive.
 */
function tediToolName(input: unknown): string | null {
	const tool = (input as { tool?: unknown } | null | undefined)?.tool;
	if (typeof tool !== "string") return null;
	const words = tool
		.slice(0, 80)
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((word) => word.toLowerCase());
	return words.length ? words.join(" ") : null;
}

/** What a create call is making, by name: "the sheet Trip budget". */
function createdThing(binding: string, input: unknown): string | null {
	if (binding !== "apps" && binding !== "outputs") return null;
	if (typeof input !== "object" || input === null) return null;
	const { title, name, content } = input as Record<string, unknown>;
	const named = binding === "apps" ? name : title;
	if (typeof named !== "string" || !named.trim()) return null;
	const kind =
		binding === "apps" ? "app" : (content as { kind?: unknown } | null)?.kind;
	const noun =
		typeof kind === "string" &&
		["app", "document", "sheet", "presentation"].includes(kind)
			? kind
			: "file";
	return `the ${noun} ${named.trim().slice(0, 80)}`;
}

/**
 * What a finished step found, shown under its label, for reads whose empty
 * result would otherwise look like success: "Read 10 of your memories",
 * "No memories matched 'harbor'".
 */
export function stepSummary(
	binding: string,
	method: string,
	input: unknown,
	value: unknown,
): string | undefined {
	if (binding === "machine" && method === "call")
		return readOnlyCommandSummary(input, value);
	if (binding === "chat" && method === "cancelSchedule")
		return "Chat schedule cancelled";
	if (binding === "tedi" && method === "call") {
		const { status, personalRead } = (value ?? {}) as {
			status?: unknown;
			personalRead?: unknown;
		};
		if (typeof personalRead === "string") return personalRead;
		if (status === "ok" && tediSchedulerAction(input) === "remove")
			return "Reminder cancelled";
		if (status === "ok") return "Returned a result";
		if (status === "needsApproval") return "Waiting for approval";
		return undefined;
	}
	if (binding !== "person" || method !== "memory" || !Array.isArray(value))
		return undefined;
	const query = (input as { query?: unknown } | null | undefined)?.query;
	const words =
		typeof query === "string" && query.trim()
			? query.trim().slice(0, 60)
			: null;
	if (value.length === 0)
		return words ? `No memories matched '${words}'` : "No memories found";
	const count = `${value.length} of your memories`;
	return words ? `Read ${count} about '${words}'` : `Read ${count}`;
}

/**
 * A command that ran without asking because it only reads. The command
 * itself stays in the step's detail.
 */
function readOnlyCommandSummary(input: unknown, value: unknown) {
	const result = value as { ranAs?: unknown; status?: unknown } | null;
	if (result?.ranAs !== "read") return undefined;
	const call = input as { machine?: unknown; input?: unknown } | null;
	const command = (call?.input as { command?: unknown } | null)?.command;
	if (typeof command !== "string") return undefined;
	const where =
		typeof call?.machine === "string" ? call.machine.slice(0, 80) : "this Mac";
	// The machine answers on its own: it may refuse, fail or not answer yet.
	switch (result.status) {
		case "done":
			return `Ran a read-only command on ${where}`;
		case "failed":
			return `${where} refused or failed a read-only command`;
		case "expired":
			return `${where} did not pick up a read-only command`;
		default:
			return `Sent a read-only command to ${where}`;
	}
}

/** Every use of a saved site sign-in is named in the chat. */
function signedInSiteStep(input: unknown): {
	label: string;
	kind: "read" | "write";
} {
	const args = (input as { args?: Record<string, unknown> } | null)?.args ?? {};
	const address = String(args.url ?? args.site ?? "");
	const url = /^https?:/.test(address) ? address : `https://${address}`;
	const site = URL.canParse(url)
		? new URL(url).hostname.replace(/^www\./, "").slice(0, 80)
		: "a site";
	const saved = `${site} with your saved sign-in`;
	switch (args.action) {
		case "list":
			return { label: "Checking which sign-ins you saved", kind: "read" };
		case "click":
			return { label: `Clicking on ${saved}`, kind: "write" };
		case "type":
			return { label: `Filling in a field on ${saved}`, kind: "write" };
		case "read":
			return { label: `Reading ${saved}`, kind: "read" };
		case "close":
			return { label: `Closing ${saved}`, kind: "read" };
		default:
			return { label: `Opening ${saved}`, kind: "read" };
	}
}

/** Names the app, tool or account, and which way the change goes. */
function connectionChange(method: string, input: unknown): string | null {
	const call = input as Record<string, unknown> | null | undefined;
	const named = (key: string) => String(call?.[key] ?? "").slice(0, 80);
	if (call && method === "setTool" && typeof call.enabled === "boolean")
		return `Turning ${call.enabled ? "on" : "off"} ${named("tool")} in ${named("app")}`;
	if (
		call &&
		method === "setAppAvailability" &&
		typeof call.enabled === "boolean"
	)
		return call.enabled
			? `Making ${named("app")} available to agents`
			: `Removing ${named("app")} from what agents can use`;
	if (call?.currentLabel && call.label && method === "renameAccount")
		return `Renaming the account ${named("currentLabel")} to ${named("label")}`;
	return call?.catalogApp && method === "installApp"
		? `Installing the app ${named("catalogApp")}`
		: null;
}

/** Says which change to a chat or a share a card asks about. */
function chosenChange(
	binding: string,
	method: string,
	input: unknown,
): string | undefined {
	const call = input as Record<string, unknown> | null | undefined;
	const named = (key: string) => String(call?.[key] ?? "").slice(0, 80);
	if (binding === "sharing" && named("person")) {
		if (method === "addPerson") return `Sharing with ${named("person")}`;
		if (method === "removePerson")
			return `Removing ${named("person")}'s access`;
	}
	if (binding === "chat") {
		const inbox = inboxChangeLabel(method, input);
		if (inbox) return inbox;
	}
	if (binding !== "chat" || method !== "organize") return;
	switch (call?.action) {
		case "rename":
			return named("title")
				? `Renaming a chat to ${named("title")}`
				: undefined;
		case "pin":
			return "Pinning a chat";
		case "unpin":
			return "Unpinning a chat";
		case "archive":
			return "Archiving a chat";
		case "restore":
			return "Restoring a chat";
		case "stop_reply":
			return "Stopping the reply in a chat";
		case "regenerate_title":
			return "Writing a new title for a chat";
	}
}

/**
 * Plain labels for the steps a turn takes, by binding and method. With the
 * call's input, a create step names what it makes.
 */
export function stepLabel(
	binding: string,
	method: string,
	input?: unknown,
	/** An app step's declared effect; a step that only reads is not a change. */
	appStepEffect?: "read" | "write",
	/** The name of the one file the call reads or changes. */
	file?: string,
): { label: string; kind: "read" | "write" } {
	const table: Record<string, Record<string, string>> = {
		outputs: {
			rename: "Renaming a file",
			nameRevision: "Naming a Sheet version",
			archive: "Archiving a file",
			restore: "Restoring a file",
			move: "Moving a file",
			duplicate: "Duplicating a file",
			setFolder: "Moving a file to a folder",
			renameFolder: "Renaming a folder",
			deleteFolder: "Removing a folder",
			pin: "Pinning or unpinning a file",
			delete: "Permanently deleting a file",
			export: "Exporting a file",
			downloadZip: "Preparing a ZIP download",
			history: "Reading version history",
			readRevision: "Reading an earlier version",
			list: "Listing documents and sheets",
			get: "Reading a document or sheet",
			viewImage: "Viewing an image",
			showImage: "Showing a picture",
			saveImage: "Saving a picture",
			generateImage: "Generating a picture",
			readFileSource: "Checking a file passage",
			readFileText: "Reading part of an uploaded file",
			searchFileText: "Searching an uploaded file",
			create: "Creating a new output",
			revise: "Saving a new revision",
			comments: "Reading comments on a document",
			comment: "Commenting on a document",
			resolveComment: "Resolving or reopening a comment",
		},
		documents: {
			read: "Reading a document",
			listSaved: "Finding saved looks and templates",
			replace: "Saving a document revision",
			edit: "Editing document blocks",
		},
		sheets: {
			read: "Reading a sheet",
			replace: "Saving a sheet revision",
			edit: "Editing sheet cells",
			filter: "Filtering sheet rows",
			convert: "Converting a sheet column",
		},
		presentations: {
			read: "Reading slides",
			listLooks: "Finding saved presentation looks",
			replace: "Saving a presentation revision",
			edit: "Editing slides",
		},
		apps: {
			rename: "Renaming an app",
			archive: "Archiving an app",
			restore: "Restoring an app",
			list: "Looking up the workspace's apps",
			access: "Checking app access",
			getCode: "Reading app code",
			versions: "Listing app versions",
			readFile: "Reading an app file",
			grep: "Searching app files",
			create: "Creating a new app",
			allowRead: "Letting an app read workspace files",
			registerSchedule: "Registering a scheduled run",
			editFile: "Editing an app draft",
			publishDraft: "Publishing an app draft",
			waitingChanges: "Listing waiting app changes",
			takeOver: "Taking over an app change",
			discardDraft: "Discarding this chat's app draft",
			writeFile: "Writing an app draft file",
			restoreVersion: "Staging an earlier app version",
			operations: "Looking up an app's steps",
			run: "Running an app step",
			template: "Reading an app template",
			addTemplate: "Adding an app from a template",
			templateUpdate: "Checking an app for a template update",
			prepareTemplateUpdate: "Preparing an app update for review",
			runHistory: "Reading app runs",
			triggers: "Reading automatic runs",
			setTrigger: "Switching an automatic run",
			deleteArchived: "Permanently deleting an app",
		},
		blueprints: {
			gallery: "Looking through the template gallery",
			galleryPage: "Reading a gallery template",
			list: "Listing the organization's templates",
			get: "Reading a template",
			versions: "Listing template versions",
			check: "Checking what a template needs",
			install: "Creating a workspace from a template",
			installFromGallery: "Creating a workspace from a gallery template",
			saveWorkspace: "Saving this workspace as a template",
			publish: "Publishing a template",
			setVisibility: "Changing a template's gallery listing",
			archive: "Archiving a template",
			restore: "Restoring a template",
			deleteArchived: "Permanently deleting a template",
			exportFile: "Exporting a template",
			importFile: "Importing a template",
		},
		sharing: {
			people: "Reading who this is shared with",
			addPerson: "Sharing with a person",
			removePerson: "Removing a person's access",
		},
		sites: {
			list: "Listing websites",
			createWebsite: "Creating a website",
			pages: "Listing website pages",
			pageDraft: "Reading a website draft",
			editPageDraft: "Editing a website draft",
			previewPageDraft: "Preparing a website draft preview",
			publishPage: "Publishing a website page",
			upsertDocsSite: "Setting up a documentation site",
			importRepository: "Importing a documentation repository",
			domain: "Checking a website domain",
			connectDomain: "Connecting a website domain",
			verifyDomain: "Verifying a website domain",
			removeDomain: "Removing a website domain",
			docs: "Reading a documentation site",
			buildDocs: "Building a documentation preview",
			previewDocs: "Opening a documentation preview",
			publishDocs: "Publishing documentation",
			rollbackDocs: "Returning documentation to an earlier build",
			docsChange: "Reading a documentation change",
			previewDocsChange: "Building a preview of a documentation change",
			commitDocsChange: "Committing a documentation change",
			searchAnalytics: "Reading search results data",
			indexing: "Checking whether Google lists a page",
			sitemaps: "Listing sitemaps",
			submitSitemap: "Submitting a sitemap to Google",
			readiness: "Checking a site for agents",
			contentSources: "Listing content sources",
			addContentSource: "Adding a content source",
			refreshContentSource: "Refreshing a content source",
			removeContentSource: "Removing a content source",
		},
		resources: {
			rename: "Renaming a workspace resource",
			remove: "Removing a workspace resource",
			setWorkspaceIcon: "Setting the workspace icon",
			list: "Checking connections",
			listDriveFiles: "Listing a connected Drive folder",
			readDriveFile: "Reading a connected Drive file",
			available: "Finding available connections",
			requestLink: "Proposing workspace connections",
			requestConnection: "Asking for a connected account",
		},
		workspaces: {
			list: "Looking up workspaces",
			get: "Reading a workspace's details",
			create: "Creating a workspace",
			update: "Renaming or describing a workspace",
			setFavorite: "Changing a workspace favorite",
			archive: "Archiving a workspace",
			restore: "Restoring a workspace",
			delete: "Deleting a workspace permanently",
			listProjects: "Checking a workspace's linked projects",
			linkProject: "Linking a project to a workspace",
			unlinkProject: "Removing a project from a workspace",
		},
		accounts: {
			list: "Checking connected accounts",
			describe: "Checking available account actions",
			read: "Reading from a connected account",
			write: "Proposing a connected account change",
		},
		connections: {
			accounts: "Checking connected accounts",
			apps: "Looking up installed apps",
			tools: "Looking up an app's tools",
			readTool: "Reading from an installed app",
			serverStatus: "Checking an app's MCP server",
			catalog: "Searching the app catalog",
			secretNames: "Listing secret names",
			handoff: "Finding the page for this step",
			setTool: "Turning an app tool on or off",
			setAppAvailability: "Changing whether agents can use an app",
			renameAccount: "Renaming a connected account",
			installApp: "Installing an app",
		},
		views: { show: "Showing a view" },
		web: { fetch: "Reading a web page" },
		organization: {
			searchMemory: "Searching organization memory",
			openMemory: "Opening an organization memory",
			getPurpose: "Reading the Purpose Charter",
			listPurposeRevisions: "Checking charter history",
			getGovernance: "Checking decision rights",
			listApprovalRules: "Reading approval rules",
			listRules: "Reading team and personal rules",
			searchAudit: "Searching the audit trail",
		},
		diagnostics: {
			getAppSummary: "Checking app success and latency",
			getAppFreshness: "Checking recent app activity",
			listToolMetrics: "Checking tool call errors",
			getAppTimeSeries: "Checking daily app activity",
			getValidationHealth: "Checking agent validation",
			getWidgetHealth: "Checking widget errors",
			getCaptureHealth: "Checking decision capture",
			getReplyDraftAcceptance: "Checking draft acceptance",
			getLessonEffectiveness: "Checking lesson results",
			getRunnerThroughput: "Checking runner throughput",
			getFactLifecycle: "Checking fact quality",
			getProducerQuality: "Checking knowledge sources",
			listGrowthSnapshots: "Checking tedi growth",
			listEvaluations: "Reading evaluation definitions",
			listEvaluationRuns: "Checking evaluation runs",
			getEvaluationRun: "Checking evaluation cases",
			checkMcpHealth: "Checking public MCP discovery",
		},
		usage: { limits: "Checking billing access" },
		team: {
			read: "Looking up people, tedis and skills",
			change: "Changing a tedi or skill",
			changeAccess: "Changing who has access",
		},
		person: {
			memory: "Reading your personal memory",
			priorities: "Reading your current priorities",
			savePriorities: "Saving your current priorities",
		},
		settings: {
			read: "Checking your settings",
			updateProfile: "Changing your display name",
			updatePreferences: "Changing your preferences",
			manageRule: "Requesting a rule change",
			setRoutingMode: "Changing how work is routed",
			setNewChatModel:
				"Changing the organization’s default model for new chats",
			setChatModels: "Changing which models people can pick in chat",
			setRoutingProfile: "Changing the preferred agents and models",
			promoteAgentVersion: "Promoting an agent version",
			requestSupport: "Sending a support request",
		},
		chat: {
			remind: "Setting a chat reminder",
			scheduleTask: "Scheduling a chat task",
			listChats: "Checking chats",
			organize: "Organizing a chat",
			listGroups: "Checking chat folders",
			changeGroups: "Changing chat folders",
			unread: "Checking unread",
			markRead: "Marking as read",
			markInboxUpdatesRead: "Clearing routine Inbox updates",
			setChatNotifications: "Changing chat notifications",
			resourceNews: "Reading task or file update settings",
			setResourceNews: "Changing task or file update settings",
			notificationSettings: "Checking notification settings",
			mute: "Changing a mute",
			sendTestNotification: "Sending a test notification",
			listPins: "Checking pinned chats",
			listMessagePins: "Checking pinned messages",
			pinMessage: "Pinning a message",
			unpinMessage: "Unpinning a message",
			unpin: "Unpinning a chat",
			listSchedules: "Checking chat schedules",
			cancelSchedule: "Cancelling a chat schedule",
			updateSchedule: "Changing a chat schedule",
			pauseSchedule: "Pausing a chat schedule",
			resumeSchedule: "Resuming a chat schedule",
			runScheduleNow: "Running a chat schedule now",
			ask: "Asking a question",
			handTo: "Handing the conversation to a tedi",
			handPart: "Handing a part to a tedi",
			readChat: "Reading a linked chat",
			destinations: "Checking where this chat could move",
			proposeMove: "Proposing a workspace for a chat",
		},
		tedi: {
			list: "Looking up the tedi's skills and tools",
			githubCommit: "Reading a GitHub commit",
			describe: "Reading a tool's arguments",
			call: "Using the tedi's tool",
		},
		folder: {
			list: "Looking in the folder",
			search: "Searching the folder",
			read: "Reading a file in the folder",
			write: "Writing a file in the folder",
			edit: "Changing a file in the folder",
		},
		machine: {
			list: "Finding computers",
			call: "Using a machine",
			read: "Reading a machine's answer",
		},
		memory: {
			read: "Reading the workspace memory",
			list: "Looking through the workspace memory",
			history: "Reading the history of a memory",
			write: "Saving to the workspace memory",
			review: "Reviewing a saved memory",
			rollback: "Restoring an earlier memory",
		},
		work: {
			list: "Reading Work items",
			listInteractions: "Reading your Work requests",
			respondInteraction: "Answering a Work request",
			askTeammates: "Asking teammates one question",
			readTeammateReplies: "Checking who replied",
			recordTeammateDecision: "Recording the choice on the task",
			listOpen: "Reading open Work items",
			insights: "Reading Work Insights",
			link: "Linking a Work Item",
			offer: "Offering to track this as Work",
			get: "Reading a Work item",
			runs: "Reading what is running",
			factoryHealth: "Reading factory run history",
			runnerHealth: "Reading dispatcher health and Work readiness",
			comment: "Commenting on a Work item",
			follow: "Following a Work item",
			unfollow: "Unfollowing a Work item",
			watchComment: "Watching for a matching comment on a Work item",
			cancelCommentWatch: "Cancelling a Work item comment watch",
			accept: "Accepting a Work item",
			handIn: "Handing in a Work item",
			create: "Filing a Work Item",
			listProjects: "Listing projects",
			listGoals: "Reading area goals",
			listProjectGoals: "Listing goals that projects can serve",
			goalMeasurement: "Reading a goal measurement",
			updateGoalMeasurement: "Saving a goal measurement",
			startRun: "Starting a run",
			readRun: "Reading a coding run",
			sendRunMessage: "Sending a follow-up to the run",
			stopRun: "Stopping a coding run",
			cancel: "Cancelling a Work item",
			snoozeRequest: "Snoozing a Work request",
			createProject: "Creating a project",
			createFactory:
				(input as { dryRun?: unknown } | null)?.dryRun === true
					? "Previewing a factory without scheduling it"
					: "Creating a factory",
			archiveFactory: "Archiving a factory",
			linkSkill: "Linking a skill",
			unlinkSkill: "Unlinking a skill",
			calendarCoordinators: "Reading calendar coordinators",
			listCalendars: "Reading calendars",
			configureCalendars: "Configuring calendar coordination",
			previewCalendars: "Previewing calendar changes",
			previewCalendarCorrections: "Previewing calendar corrections",
			listImportGroups: "Reading Work groups",
			importTasks: "Importing tasks",
			editComment: "Editing a comment",
			deleteComment: "Deleting a comment",
			relations: "Reading Work dependencies",
			addRelation: "Adding a Work dependency",
			removeRelation: "Removing a Work dependency",
			setParent: "Changing a Work item's parent",
			snooze: "Snoozing a Work item",
			updateProject: "Updating a project",
			archiveProject: "Archiving a project",
			restoreProject: "Restoring a project",
			pauseFactory: "Pausing a factory",
			resumeFactory: "Resuming a factory",
			runSkill: "Running a skill now",
		},
	};
	const chatAction = chatActionGate(binding, method);
	const write =
		(chatAction !== undefined && chatAction !== "read") ||
		(binding === "chat" &&
			[
				"remind",
				"scheduleTask",
				"cancelSchedule",
				"updateSchedule",
				"pauseSchedule",
				"resumeSchedule",
				"runScheduleNow",
			].includes(method)) ||
		(binding === "connections" && isConnectionChange(method)) ||
		(isWorkspaceFileAction(binding, method) &&
			method !== "export" &&
			method !== "downloadZip") ||
		(binding === "workspaces" &&
			!["list", "get", "listProjects"].includes(method)) ||
		(binding === "outputs" &&
			(method === "saveImage" || method === "generateImage")) ||
		(binding === "apps" &&
			[
				"editFile",
				"writeFile",
				"restoreVersion",
				"takeOver",
				"discardDraft",
				"publishDraft",
				"registerSchedule",
				"allowRead",
				...(appStepEffect === "read" ? [] : ["run"]),
			].includes(method)) ||
		(binding === "work" &&
			[
				"startRun",
				"sendRunMessage",
				"stopRun",
				"comment",
				"accept",
				"handIn",
				"respondInteraction",
				"cancel",
				"snoozeRequest",
				"createProject",
				"createFactory",
				"archiveFactory",
				"linkSkill",
				"unlinkSkill",
				"configureCalendars",
				"previewCalendars",
				"previewCalendarCorrections",
				"watchComment",
				"cancelCommentWatch",
				"editComment",
				"deleteComment",
				"addRelation",
				"removeRelation",
				"setParent",
				"snooze",
				"updateProject",
				"archiveProject",
				"restoreProject",
				"pauseFactory",
				"resumeFactory",
				"runSkill",
			].includes(method)) ||
		(binding === "person" && method === "savePriorities") ||
		(binding === "settings" && method !== "read") ||
		(binding === "folder" && (method === "write" || method === "edit")) ||
		(binding === "team" && method !== "read") ||
		(binding === "machine" &&
			["write_file", "edit_file"].includes(
				(input as { tool?: string } | null | undefined)?.tool ?? "",
			)) ||
		(binding === "sheets" && (method === "filter" || method === "convert")) ||
		method === "create" ||
		method === "revise" ||
		(["documents", "sheets", "presentations"].includes(binding) &&
			(method === "replace" || method === "edit"));
	const created = method === "create" ? createdThing(binding, input) : null;
	const verb = file ? fileVerb(binding, method, input) : undefined;
	const tediTool =
		binding === "tedi" && method === "call" ? tediToolName(input) : null;
	if (tediTool) {
		switch (tediSchedulerAction(input)) {
			case "add":
				return { label: "Setting a reminder", kind: "write" };
			case "remove":
				return { label: "Cancelling a reminder", kind: "write" };
			case "list":
				return { label: "Listing reminders in this chat", kind: "read" };
		}
	}
	const connection =
		binding === "connections" ? connectionChange(method, input) : null;
	if (connection) return { label: connection, kind: "write" };
	if (tediTool === tediToolName({ tool: GUEST_SIGNED_IN_SITE_TOOL }))
		return signedInSiteStep(input);
	return {
		label: created
			? `Creating ${created}`
			: tediTool
				? `Using ${tediTool}`
				: verb
					? `${verb} ${file}`
					: ((binding === "team"
							? teamActionLabel(input)
							: chosenChange(binding, method, input)) ??
						table[binding]?.[method] ??
						"Using a workspace tool"),
		kind: write ? "write" : "read",
	};
}
