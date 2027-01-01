import { WorkerEntrypoint } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { localFolderConfig } from "@tedix/api-contract/schemas/local-folder";
import {
	BINDING_NAMES,
	type BindingName,
	FOLDER_BINDING,
} from "./binding-names";
import type { WorkspaceEnv, WorkspaceScope } from "./env";

interface LoopbackProps {
	objectName: string;
	scope: WorkspaceScope;
	turnId: string;
	/** The code run this stub was made for. */
	runId: string;
	/** Stable across executions of the same script, unlike the run's access fence. */
	operationId: string;
	binding: BindingName;
}

export function loopbackEnv(
	loopback: (options: { props: LoopbackProps }) => unknown,
	run: Omit<LoopbackProps, "binding">,
	workspaceEnv: WorkspaceEnv,
): Record<string, unknown> {
	const env: Record<string, unknown> = {};
	for (const binding of BINDING_NAMES)
		env[binding] = loopback({ props: { ...run, binding } });
	if (localFolderConfig(workspaceEnv))
		env[FOLDER_BINDING] = loopback({
			props: { ...run, binding: FOLDER_BINDING },
		});
	return env;
}

/**
 * The stub the sandbox sees as `env.<binding>`. Every method forwards to the
 * workspace object, where the wrapped binding checks, runs and records it.
 */
export class WorkspaceBindingLoopback extends WorkerEntrypoint<
	WorkspaceEnv,
	LoopbackProps
> {
	async #call(method: string, args: unknown[]) {
		const props = this.ctx.props;
		const call = args[0] as { sequence?: number; args?: unknown[] } | undefined;
		if (
			args.length !== 1 ||
			!Number.isSafeInteger(call?.sequence) ||
			(call?.sequence ?? 0) < 1 ||
			!Array.isArray(call?.args)
		)
			return {
				ok: false,
				error: "Missing script call identity; nothing was sent.",
			};
		const callKey = JSON.stringify([
			props.turnId,
			props.operationId,
			call.sequence,
		]);
		const parent = durableObjectStubByName(
			this.env.WORKSPACE,
			this.env,
			props.objectName,
		) as unknown as {
			callBinding(
				scope: WorkspaceScope,
				input: {
					turnId: string;
					runId: string;
					callKey: string;
					binding: string;
					method: string;
					args: unknown[];
				},
			): Promise<{ ok: boolean; value?: unknown; error?: string }>;
		};
		// Returned, not thrown: a refusal is an ordinary answer here, and the
		// sandbox harness turns it into the throw the model's code sees.
		return parent.callBinding(props.scope, {
			turnId: props.turnId,
			runId: props.runId,
			callKey,
			binding: props.binding,
			method,
			args: call.args,
		});
	}
	list(...args: unknown[]) {
		return this.#call("list", args);
	}
	listSaved(...args: unknown[]) {
		return this.#call("listSaved", args);
	}
	listLooks(...args: unknown[]) {
		return this.#call("listLooks", args);
	}
	combineBackgroundResults(...args: unknown[]) {
		return this.#call("combineBackgroundResults", args);
	}
	/** `web.fetch`: an entrypoint's own `fetch` is HTTP, so the harness calls this name. */
	fetchPage(...args: unknown[]) {
		return this.#call("fetch", args);
	}
	search(...args: unknown[]) {
		return this.#call("search", args);
	}
	listOpen(...args: unknown[]) {
		return this.#call("listOpen", args);
	}
	openFile(...args: unknown[]) {
		return this.#call("openFile", args);
	}
	insights(...args: unknown[]) {
		return this.#call("insights", args);
	}
	searchContent(...args: unknown[]) {
		return this.#call("searchContent", args);
	}
	listInteractions(...args: unknown[]) {
		return this.#call("listInteractions", args);
	}
	respondInteraction(...args: unknown[]) {
		return this.#call("respondInteraction", args);
	}
	askTeammates(...args: unknown[]) {
		return this.#call("askTeammates", args);
	}
	readTeammateReplies(...args: unknown[]) {
		return this.#call("readTeammateReplies", args);
	}
	recordTeammateDecision(...args: unknown[]) {
		return this.#call("recordTeammateDecision", args);
	}
	listProjects(...args: unknown[]) {
		return this.#call("listProjects", args);
	}
	listGoals(...args: unknown[]) {
		return this.#call("listGoals", args);
	}
	listProjectGoals(...args: unknown[]) {
		return this.#call("listProjectGoals", args);
	}
	goalMeasurement(...args: unknown[]) {
		return this.#call("goalMeasurement", args);
	}
	updateGoalMeasurement(...args: unknown[]) {
		return this.#call("updateGoalMeasurement", args);
	}
	link(...args: unknown[]) {
		return this.#call("link", args);
	}
	follow(...args: unknown[]) {
		return this.#call("follow", args);
	}
	unfollow(...args: unknown[]) {
		return this.#call("unfollow", args);
	}
	watchComment(...args: unknown[]) {
		return this.#call("watchComment", args);
	}
	cancelCommentWatch(...args: unknown[]) {
		return this.#call("cancelCommentWatch", args);
	}
	offer(...args: unknown[]) {
		return this.#call("offer", args);
	}
	startRun(...args: unknown[]) {
		return this.#call("startRun", args);
	}
	readRun(...args: unknown[]) {
		return this.#call("readRun", args);
	}
	sendRunMessage(...args: unknown[]) {
		return this.#call("sendRunMessage", args);
	}
	stopRun(...args: unknown[]) {
		return this.#call("stopRun", args);
	}
	listImportGroups(...args: unknown[]) {
		return this.#call("listImportGroups", args);
	}
	importTasks(...args: unknown[]) {
		return this.#call("importTasks", args);
	}
	editComment(...args: unknown[]) {
		return this.#call("editComment", args);
	}
	deleteComment(...args: unknown[]) {
		return this.#call("deleteComment", args);
	}
	relations(...args: unknown[]) {
		return this.#call("relations", args);
	}
	addRelation(...args: unknown[]) {
		return this.#call("addRelation", args);
	}
	removeRelation(...args: unknown[]) {
		return this.#call("removeRelation", args);
	}
	setParent(...args: unknown[]) {
		return this.#call("setParent", args);
	}
	snooze(...args: unknown[]) {
		return this.#call("snooze", args);
	}
	updateProject(...args: unknown[]) {
		return this.#call("updateProject", args);
	}
	archiveProject(...args: unknown[]) {
		return this.#call("archiveProject", args);
	}
	restoreProject(...args: unknown[]) {
		return this.#call("restoreProject", args);
	}
	pauseFactory(...args: unknown[]) {
		return this.#call("pauseFactory", args);
	}
	resumeFactory(...args: unknown[]) {
		return this.#call("resumeFactory", args);
	}
	runSkill(...args: unknown[]) {
		return this.#call("runSkill", args);
	}
	cancel(...args: unknown[]) {
		return this.#call("cancel", args);
	}
	handIn(...args: unknown[]) {
		return this.#call("handIn", args);
	}
	snoozeRequest(...args: unknown[]) {
		return this.#call("snoozeRequest", args);
	}
	createProject(...args: unknown[]) {
		return this.#call("createProject", args);
	}
	createFactory(...args: unknown[]) {
		return this.#call("createFactory", args);
	}
	archiveFactory(...args: unknown[]) {
		return this.#call("archiveFactory", args);
	}
	linkSkill(...args: unknown[]) {
		return this.#call("linkSkill", args);
	}
	unlinkSkill(...args: unknown[]) {
		return this.#call("unlinkSkill", args);
	}
	calendarCoordinators(...args: unknown[]) {
		return this.#call("calendarCoordinators", args);
	}
	listCalendars(...args: unknown[]) {
		return this.#call("listCalendars", args);
	}
	configureCalendars(...args: unknown[]) {
		return this.#call("configureCalendars", args);
	}
	previewCalendars(...args: unknown[]) {
		return this.#call("previewCalendars", args);
	}
	previewCalendarCorrections(...args: unknown[]) {
		return this.#call("previewCalendarCorrections", args);
	}
	runs(...args: unknown[]) {
		return this.#call("runs", args);
	}
	factoryHealth(...args: unknown[]) {
		return this.#call("factoryHealth", args);
	}
	runnerHealth(...args: unknown[]) {
		return this.#call("runnerHealth", args);
	}
	comment(...args: unknown[]) {
		return this.#call("comment", args);
	}
	accept(...args: unknown[]) {
		return this.#call("accept", args);
	}
	write(...args: unknown[]) {
		return this.#call("write", args);
	}
	mode(...args: unknown[]) {
		return this.#call("mode", args);
	}
	history(...args: unknown[]) {
		return this.#call("history", args);
	}
	review(...args: unknown[]) {
		return this.#call("review", args);
	}
	rollback(...args: unknown[]) {
		return this.#call("rollback", args);
	}
	readFile(...args: unknown[]) {
		return this.#call("readFile", args);
	}
	editFile(...args: unknown[]) {
		return this.#call("editFile", args);
	}
	publishDraft(...args: unknown[]) {
		return this.#call("publishDraft", args);
	}
	waitingChanges(...args: unknown[]) {
		return this.#call("waitingChanges", args);
	}
	takeOver(...args: unknown[]) {
		return this.#call("takeOver", args);
	}
	discardDraft(...args: unknown[]) {
		return this.#call("discardDraft", args);
	}
	operations(...args: unknown[]) {
		return this.#call("operations", args);
	}
	available(...args: unknown[]) {
		return this.#call("available", args);
	}
	requestLink(...args: unknown[]) {
		return this.#call("requestLink", args);
	}
	run(...args: unknown[]) {
		return this.#call("run", args);
	}
	writeFile(...args: unknown[]) {
		return this.#call("writeFile", args);
	}
	grep(...args: unknown[]) {
		return this.#call("grep", args);
	}
	versions(...args: unknown[]) {
		return this.#call("versions", args);
	}
	restoreVersion(...args: unknown[]) {
		return this.#call("restoreVersion", args);
	}
	registerSchedule(...args: unknown[]) {
		return this.#call("registerSchedule", args);
	}
	allowRead(...args: unknown[]) {
		return this.#call("allowRead", args);
	}
	access(...args: unknown[]) {
		return this.#call("access", args);
	}
	getCode(...args: unknown[]) {
		return this.#call("getCode", args);
	}
	get(...args: unknown[]) {
		return this.#call("get", args);
	}
	viewImage(...args: unknown[]) {
		return this.#call("viewImage", args);
	}
	showImage(...args: unknown[]) {
		return this.#call("showImage", args);
	}
	saveImage(...args: unknown[]) {
		return this.#call("saveImage", args);
	}
	generateImage(...args: unknown[]) {
		return this.#call("generateImage", args);
	}
	readFileSource(...args: unknown[]) {
		return this.#call("readFileSource", args);
	}
	sourceStatus(...args: unknown[]) {
		return this.#call("sourceStatus", args);
	}
	readFileText(...args: unknown[]) {
		return this.#call("readFileText", args);
	}
	searchFileText(...args: unknown[]) {
		return this.#call("searchFileText", args);
	}
	create(...args: unknown[]) {
		return this.#call("create", args);
	}
	rename(...args: unknown[]) {
		return this.#call("rename", args);
	}

	nameRevision(...args: unknown[]) {
		return this.#call("nameRevision", args);
	}

	archive(...args: unknown[]) {
		return this.#call("archive", args);
	}

	restore(...args: unknown[]) {
		return this.#call("restore", args);
	}

	move(...args: unknown[]) {
		return this.#call("move", args);
	}

	duplicate(...args: unknown[]) {
		return this.#call("duplicate", args);
	}

	previewSheetYearCopy(...args: unknown[]) {
		return this.#call("previewSheetYearCopy", args);
	}

	draftAgenda(...args: unknown[]) {
		return this.#call("draftAgenda", args);
	}

	remove(...args: unknown[]) {
		return this.#call("remove", args);
	}

	setFolder(...args: unknown[]) {
		return this.#call("setFolder", args);
	}

	renameFolder(...args: unknown[]) {
		return this.#call("renameFolder", args);
	}

	deleteFolder(...args: unknown[]) {
		return this.#call("deleteFolder", args);
	}

	pin(...args: unknown[]) {
		return this.#call("pin", args);
	}

	delete(...args: unknown[]) {
		return this.#call("delete", args);
	}

	export(...args: unknown[]) {
		return this.#call("export", args);
	}

	downloadZip(...args: unknown[]) {
		return this.#call("downloadZip", args);
	}

	readRevision(...args: unknown[]) {
		return this.#call("readRevision", args);
	}

	saveChatFile(...args: unknown[]) {
		return this.#call("saveChatFile", args);
	}

	setWorkspaceIcon(...args: unknown[]) {
		return this.#call("setWorkspaceIcon", args);
	}

	revise(...args: unknown[]) {
		return this.#call("revise", args);
	}
	read(...args: unknown[]) {
		return this.#call("read", args);
	}
	readChart(...args: unknown[]) {
		return this.#call("readChart", args);
	}
	filter(...args: unknown[]) {
		return this.#call("filter", args);
	}
	convert(...args: unknown[]) {
		return this.#call("convert", args);
	}
	describe(...args: unknown[]) {
		return this.#call("describe", args);
	}
	githubCommit(...args: unknown[]) {
		return this.#call("githubCommit", args);
	}
	replace(...args: unknown[]) {
		return this.#call("replace", args);
	}
	edit(...args: unknown[]) {
		return this.#call("edit", args);
	}
	show(...args: unknown[]) {
		return this.#call("show", args);
	}
	listDriveFiles(...args: unknown[]) {
		return this.#call("listDriveFiles", args);
	}
	readDriveFile(...args: unknown[]) {
		return this.#call("readDriveFile", args);
	}
	requestConnection(...args: unknown[]) {
		return this.#call("requestConnection", args);
	}
	accounts(...args: unknown[]) {
		return this.#call("accounts", args);
	}
	apps(...args: unknown[]) {
		return this.#call("apps", args);
	}
	tools(...args: unknown[]) {
		return this.#call("tools", args);
	}
	readTool(...args: unknown[]) {
		return this.#call("readTool", args);
	}
	serverStatus(...args: unknown[]) {
		return this.#call("serverStatus", args);
	}
	catalog(...args: unknown[]) {
		return this.#call("catalog", args);
	}
	secretNames(...args: unknown[]) {
		return this.#call("secretNames", args);
	}
	handoff(...args: unknown[]) {
		return this.#call("handoff", args);
	}
	setTool(...args: unknown[]) {
		return this.#call("setTool", args);
	}
	setAppAvailability(...args: unknown[]) {
		return this.#call("setAppAvailability", args);
	}
	renameAccount(...args: unknown[]) {
		return this.#call("renameAccount", args);
	}
	installApp(...args: unknown[]) {
		return this.#call("installApp", args);
	}
	/** `machine.call`. */
	call(...args: unknown[]) {
		return this.#call("call", args);
	}
	/** `person.memory`. */
	memory(...args: unknown[]) {
		return this.#call("memory", args);
	}
	/** `person.priorities`. */
	priorities(...args: unknown[]) {
		return this.#call("priorities", args);
	}
	/** `person.savePriorities`. */
	savePriorities(...args: unknown[]) {
		return this.#call("savePriorities", args);
	}
	getAppSummary(...args: unknown[]) {
		return this.#call("getAppSummary", args);
	}
	getAppFreshness(...args: unknown[]) {
		return this.#call("getAppFreshness", args);
	}
	listToolMetrics(...args: unknown[]) {
		return this.#call("listToolMetrics", args);
	}
	getAppTimeSeries(...args: unknown[]) {
		return this.#call("getAppTimeSeries", args);
	}
	getValidationHealth(...args: unknown[]) {
		return this.#call("getValidationHealth", args);
	}
	getWidgetHealth(...args: unknown[]) {
		return this.#call("getWidgetHealth", args);
	}
	getCaptureHealth(...args: unknown[]) {
		return this.#call("getCaptureHealth", args);
	}
	getReplyDraftAcceptance(...args: unknown[]) {
		return this.#call("getReplyDraftAcceptance", args);
	}
	getLessonEffectiveness(...args: unknown[]) {
		return this.#call("getLessonEffectiveness", args);
	}
	getRunnerThroughput(...args: unknown[]) {
		return this.#call("getRunnerThroughput", args);
	}
	getFactLifecycle(...args: unknown[]) {
		return this.#call("getFactLifecycle", args);
	}
	getProducerQuality(...args: unknown[]) {
		return this.#call("getProducerQuality", args);
	}
	listGrowthSnapshots(...args: unknown[]) {
		return this.#call("listGrowthSnapshots", args);
	}
	listEvaluations(...args: unknown[]) {
		return this.#call("listEvaluations", args);
	}
	listEvaluationRuns(...args: unknown[]) {
		return this.#call("listEvaluationRuns", args);
	}
	getEvaluationRun(...args: unknown[]) {
		return this.#call("getEvaluationRun", args);
	}
	checkMcpHealth(...args: unknown[]) {
		return this.#call("checkMcpHealth", args);
	}
	getPurpose(...args: unknown[]) {
		return this.#call("getPurpose", args);
	}
	searchMemory(...args: unknown[]) {
		return this.#call("searchMemory", args);
	}
	openMemory(...args: unknown[]) {
		return this.#call("openMemory", args);
	}
	listPurposeRevisions(...args: unknown[]) {
		return this.#call("listPurposeRevisions", args);
	}
	getGovernance(...args: unknown[]) {
		return this.#call("getGovernance", args);
	}
	listApprovalRules(...args: unknown[]) {
		return this.#call("listApprovalRules", args);
	}
	listRules(...args: unknown[]) {
		return this.#call("listRules", args);
	}
	searchAudit(...args: unknown[]) {
		return this.#call("searchAudit", args);
	}
	/** `settings.updateProfile`. */
	updateProfile(...args: unknown[]) {
		return this.#call("updateProfile", args);
	}
	/** `settings.updatePreferences`. */
	updatePreferences(...args: unknown[]) {
		return this.#call("updatePreferences", args);
	}
	manageRule(...args: unknown[]) {
		return this.#call("manageRule", args);
	}
	/** `settings.setRoutingMode`. */
	setRoutingMode(...args: unknown[]) {
		return this.#call("setRoutingMode", args);
	}
	setNewChatModel(...args: unknown[]) {
		return this.#call("setNewChatModel", args);
	}
	setChatModels(...args: unknown[]) {
		return this.#call("setChatModels", args);
	}
	/** `settings.setRoutingProfile`. */
	setRoutingProfile(...args: unknown[]) {
		return this.#call("setRoutingProfile", args);
	}
	/** `settings.promoteAgentVersion`. */
	promoteAgentVersion(...args: unknown[]) {
		return this.#call("promoteAgentVersion", args);
	}
	/** `settings.requestSupport`. */
	requestSupport(...args: unknown[]) {
		return this.#call("requestSupport", args);
	}
	/** `team.change`. */
	change(...args: unknown[]) {
		return this.#call("change", args);
	}
	/** `team.changeAccess`. */
	changeAccess(...args: unknown[]) {
		return this.#call("changeAccess", args);
	}
	/** `usage.limits`. */
	limits(...args: unknown[]) {
		return this.#call("limits", args);
	}
	listNotifications(...args: unknown[]) {
		return this.#call("listNotifications", args);
	}
	/** `chat.unread`. */
	unread(...args: unknown[]) {
		return this.#call("unread", args);
	}
	/** `chat.markRead`. */
	markRead(...args: unknown[]) {
		return this.#call("markRead", args);
	}
	markInboxUpdatesRead(...args: unknown[]) {
		return this.#call("markInboxUpdatesRead", args);
	}
	/** `chat.setChatNotifications`. */
	setChatNotifications(...args: unknown[]) {
		return this.#call("setChatNotifications", args);
	}
	/** `chat.resourceNews`. */
	resourceNews(...args: unknown[]) {
		return this.#call("resourceNews", args);
	}
	/** `chat.setResourceNews`. */
	setResourceNews(...args: unknown[]) {
		return this.#call("setResourceNews", args);
	}
	/** `chat.notificationSettings`. */
	notificationSettings(...args: unknown[]) {
		return this.#call("notificationSettings", args);
	}
	/** `chat.mute`. */
	mute(...args: unknown[]) {
		return this.#call("mute", args);
	}
	/** `chat.sendTestNotification`. */
	sendTestNotification(...args: unknown[]) {
		return this.#call("sendTestNotification", args);
	}
	/** `chat.handTo`. */
	handTo(...args: unknown[]) {
		return this.#call("handTo", args);
	}
	/** `chat.handPart`. */
	handPart(...args: unknown[]) {
		return this.#call("handPart", args);
	}
	/** `chat.ask`. */
	ask(...args: unknown[]) {
		return this.#call("ask", args);
	}
	/** `chat.readChat`. */
	readChat(...args: unknown[]) {
		return this.#call("readChat", args);
	}
	/** `chat.destinations`. */
	destinations(...args: unknown[]) {
		return this.#call("destinations", args);
	}
	/** `chat.proposeMove`. */
	proposeMove(...args: unknown[]) {
		return this.#call("proposeMove", args);
	}
	remind(...args: unknown[]) {
		return this.#call("remind", args);
	}
	scheduleTask(...args: unknown[]) {
		return this.#call("scheduleTask", args);
	}
	update(...args: unknown[]) {
		return this.#call("update", args);
	}
	setFavorite(...args: unknown[]) {
		return this.#call("setFavorite", args);
	}
	linkProject(...args: unknown[]) {
		return this.#call("linkProject", args);
	}
	unlinkProject(...args: unknown[]) {
		return this.#call("unlinkProject", args);
	}
	listChats(...args: unknown[]) {
		return this.#call("listChats", args);
	}
	organize(...args: unknown[]) {
		return this.#call("organize", args);
	}
	listGroups(...args: unknown[]) {
		return this.#call("listGroups", args);
	}
	changeGroups(...args: unknown[]) {
		return this.#call("changeGroups", args);
	}
	listPins(...args: unknown[]) {
		return this.#call("listPins", args);
	}
	unpin(...args: unknown[]) {
		return this.#call("unpin", args);
	}
	listMessagePins(...args: unknown[]) {
		return this.#call("listMessagePins", args);
	}
	pinMessage(...args: unknown[]) {
		return this.#call("pinMessage", args);
	}
	unpinMessage(...args: unknown[]) {
		return this.#call("unpinMessage", args);
	}
	listSchedules(...args: unknown[]) {
		return this.#call("listSchedules", args);
	}
	cancelSchedule(...args: unknown[]) {
		return this.#call("cancelSchedule", args);
	}
	updateSchedule(...args: unknown[]) {
		return this.#call("updateSchedule", args);
	}
	pauseSchedule(...args: unknown[]) {
		return this.#call("pauseSchedule", args);
	}
	resumeSchedule(...args: unknown[]) {
		return this.#call("resumeSchedule", args);
	}
	runScheduleNow(...args: unknown[]) {
		return this.#call("runScheduleNow", args);
	}
	starters(...args: unknown[]) {
		return this.#call("starters", args);
	}
	template(...args: unknown[]) {
		return this.#call("template", args);
	}
	addTemplate(...args: unknown[]) {
		return this.#call("addTemplate", args);
	}
	templateUpdate(...args: unknown[]) {
		return this.#call("templateUpdate", args);
	}
	prepareTemplateUpdate(...args: unknown[]) {
		return this.#call("prepareTemplateUpdate", args);
	}
	comments(...args: unknown[]) {
		return this.#call("comments", args);
	}
	resolveComment(...args: unknown[]) {
		return this.#call("resolveComment", args);
	}
	runHistory(...args: unknown[]) {
		return this.#call("runHistory", args);
	}
	triggers(...args: unknown[]) {
		return this.#call("triggers", args);
	}
	setTrigger(...args: unknown[]) {
		return this.#call("setTrigger", args);
	}
	deleteArchived(...args: unknown[]) {
		return this.#call("deleteArchived", args);
	}
	gallery(...args: unknown[]) {
		return this.#call("gallery", args);
	}
	galleryPage(...args: unknown[]) {
		return this.#call("galleryPage", args);
	}
	check(...args: unknown[]) {
		return this.#call("check", args);
	}
	install(...args: unknown[]) {
		return this.#call("install", args);
	}
	installFromGallery(...args: unknown[]) {
		return this.#call("installFromGallery", args);
	}
	saveWorkspace(...args: unknown[]) {
		return this.#call("saveWorkspace", args);
	}
	publish(...args: unknown[]) {
		return this.#call("publish", args);
	}
	setVisibility(...args: unknown[]) {
		return this.#call("setVisibility", args);
	}
	exportFile(...args: unknown[]) {
		return this.#call("exportFile", args);
	}
	importFile(...args: unknown[]) {
		return this.#call("importFile", args);
	}
	createWebsite(...args: unknown[]) {
		return this.#call("createWebsite", args);
	}
	pages(...args: unknown[]) {
		return this.#call("pages", args);
	}
	pageDraft(...args: unknown[]) {
		return this.#call("pageDraft", args);
	}
	editPageDraft(...args: unknown[]) {
		return this.#call("editPageDraft", args);
	}
	previewPageDraft(...args: unknown[]) {
		return this.#call("previewPageDraft", args);
	}
	publishPage(...args: unknown[]) {
		return this.#call("publishPage", args);
	}
	upsertDocsSite(...args: unknown[]) {
		return this.#call("upsertDocsSite", args);
	}
	importRepository(...args: unknown[]) {
		return this.#call("importRepository", args);
	}
	domain(...args: unknown[]) {
		return this.#call("domain", args);
	}
	connectDomain(...args: unknown[]) {
		return this.#call("connectDomain", args);
	}
	verifyDomain(...args: unknown[]) {
		return this.#call("verifyDomain", args);
	}
	removeDomain(...args: unknown[]) {
		return this.#call("removeDomain", args);
	}
	docs(...args: unknown[]) {
		return this.#call("docs", args);
	}
	buildDocs(...args: unknown[]) {
		return this.#call("buildDocs", args);
	}
	previewDocs(...args: unknown[]) {
		return this.#call("previewDocs", args);
	}
	publishDocs(...args: unknown[]) {
		return this.#call("publishDocs", args);
	}
	rollbackDocs(...args: unknown[]) {
		return this.#call("rollbackDocs", args);
	}
	docsChange(...args: unknown[]) {
		return this.#call("docsChange", args);
	}
	previewDocsChange(...args: unknown[]) {
		return this.#call("previewDocsChange", args);
	}
	commitDocsChange(...args: unknown[]) {
		return this.#call("commitDocsChange", args);
	}
	searchAnalytics(...args: unknown[]) {
		return this.#call("searchAnalytics", args);
	}
	indexing(...args: unknown[]) {
		return this.#call("indexing", args);
	}
	sitemaps(...args: unknown[]) {
		return this.#call("sitemaps", args);
	}
	submitSitemap(...args: unknown[]) {
		return this.#call("submitSitemap", args);
	}
	readiness(...args: unknown[]) {
		return this.#call("readiness", args);
	}
	people(...args: unknown[]) {
		return this.#call("people", args);
	}
	addPerson(...args: unknown[]) {
		return this.#call("addPerson", args);
	}
	removePerson(...args: unknown[]) {
		return this.#call("removePerson", args);
	}
	clientShares(...args: unknown[]) {
		return this.#call("clientShares", args);
	}
	previewClientShare(...args: unknown[]) {
		return this.#call("previewClientShare", args);
	}
	previewClientFile(...args: unknown[]) {
		return this.#call("previewClientFile", args);
	}
	grantClientShare(...args: unknown[]) {
		return this.#call("grantClientShare", args);
	}
	revokeClientShare(...args: unknown[]) {
		return this.#call("revokeClientShare", args);
	}
	contentSources(...args: unknown[]) {
		return this.#call("contentSources", args);
	}
	addContentSource(...args: unknown[]) {
		return this.#call("addContentSource", args);
	}
	refreshContentSource(...args: unknown[]) {
		return this.#call("refreshContentSource", args);
	}
	removeContentSource(...args: unknown[]) {
		return this.#call("removeContentSource", args);
	}
}
