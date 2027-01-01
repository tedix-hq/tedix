import {
	WorkspaceTeamAccessSchema,
	WorkspaceTeamChangeSchema,
} from "@tedix/api-contract/schemas/workspace-team";
import { WorkspaceWorkAnswerSchema } from "@tedix/api-contract/schemas/workspace-work-inbox";
import {
	BINDING_NAMES,
	type BindingName,
	FOLDER_BINDING,
} from "./binding-names";
import { isConnectionChange } from "./approval-modes";
import { parseConnectionCall } from "./bindings/connections";
import { callFailureText } from "./call-failure";
import { chatActionGate } from "./chat-actions";
import { boundedEventInput } from "./event-ledger";
import {
	isWorkspaceFileAction,
	parseWorkspaceFileAction,
} from "./file-actions";
import { prioritiesInput } from "./person-priorities";
import { settingsInput } from "./person-settings";
import { parseWorkspaceManagement } from "./workspace-management";
import { validateCommandJobCount } from "./workspace-run-report-helpers";

export function isBindingName(binding: string): binding is BindingName {
	return (
		binding === FOLDER_BINDING ||
		(BINDING_NAMES as readonly string[]).includes(binding)
	);
}

/**
 * Calls that only read, so a failure means nothing changed. The methods' own
 * risk tier does not say so: `tedi.call` and `machine.call` pass as reads
 * until an inner gate looks at the tool, and card proposals count as reads.
 */
const READ_CALLS: Partial<Record<BindingName, readonly string[]>> = {
	folder: ["list", "search", "read"],
	outputs: [
		"list",
		"get",
		"sourceStatus",
		"viewImage",
		"readFileText",
		"searchFileText",
		"readFileSource",
	],
	documents: ["read", "listSaved"],
	sheets: ["read", "readChart"],
	presentations: ["read", "listLooks"],
	apps: [
		"list",
		"access",
		"operations",
		"getCode",
		"versions",
		"readFile",
		"grep",
		"waitingChanges",
	],
	resources: ["list", "listDriveFiles", "readDriveFile", "available"],
	workspaces: ["list", "get", "listProjects"],
	accounts: ["list", "describe"],
	connections: [
		"accounts",
		"apps",
		"tools",
		"readTool",
		"serverStatus",
		"catalog",
		"secretNames",
		"handoff",
	],
	work: [
		"list",
		"listOpen",
		"openFile",
		"insights",
		"searchContent",
		"listInteractions",
		"get",
		"openFile",
		"runs",
		"runnerHealth",
		"factoryHealth",
		"listProjects",
		"listGoals",
		"listProjectGoals",
		"goalMeasurement",
		"readRun",
		"relations",
		"calendarCoordinators",
		"listCalendars",
	],
	web: ["fetch"],
	machine: ["list", "read"],
	memory: ["mode", "read", "list", "history"],
	organization: [
		"searchMemory",
		"openMemory",
		"getPurpose",
		"listPurposeRevisions",
		"getGovernance",
		"listApprovalRules",
		"listRules",
		"searchAudit",
	],
	diagnostics: [
		"getAppSummary",
		"getAppFreshness",
		"listToolMetrics",
		"getAppTimeSeries",
		"getValidationHealth",
		"getWidgetHealth",
		"getCaptureHealth",
		"getReplyDraftAcceptance",
		"getLessonEffectiveness",
		"getRunnerThroughput",
		"getFactLifecycle",
		"getProducerQuality",
		"listGrowthSnapshots",
		"listEvaluations",
		"listEvaluationRuns",
		"getEvaluationRun",
		"checkMcpHealth",
	],
	usage: ["limits"],
	person: ["memory", "priorities"],
	settings: ["read"],
	team: ["read"],
	tedi: ["list", "describe", "githubCommit"],
	chat: [
		"listChats",
		"listGroups",
		"listPins",
		"listMessagePins",
		"listSchedules",
		"destinations",
		"unread",
		"listNotifications",
		"readChat",
		"notificationSettings",
	],
};

export function isReadCall(binding: BindingName, method: string) {
	return (
		READ_CALLS[binding]?.includes(method) === true ||
		chatActionGate(binding, method) === "read"
	);
}

export function isBackgroundBindingCall(binding: BindingName, method: string) {
	return (
		(binding === "chat" &&
			[
				"scheduleTask",
				"updateSchedule",
				"resumeSchedule",
				"runScheduleNow",
			].includes(method)) ||
		(binding === "work" && method === "startRun")
	);
}

export function prepareBindingArguments(
	binding: BindingName,
	method: string,
	args: unknown[],
): { ok: true; args: unknown[] } | { ok: false; error: string } {
	if (binding === "machine" && method === "combineBackgroundResults") {
		try {
			validateCommandJobCount((args[0] as { jobs?: unknown } | null)?.jobs);
		} catch (error) {
			return { ok: false, error: callFailureText(error) };
		}
	}
	// Checked before the approval card, which must show the whole change.
	if (isWorkspaceFileAction(binding, method)) {
		try {
			parseWorkspaceFileAction(binding, method, args[0]);
		} catch (error) {
			return { ok: false, error: callFailureText(error) };
		}
	}
	if (
		binding === "work" &&
		!isReadCall(binding, method) &&
		(args[0] == null ||
			(typeof args[0] === "object" && Object.keys(args[0]).length === 0))
	)
		return {
			ok: false,
			error: `Missing arguments for work.${method}. Check the method's required fields before requesting approval.`,
		};
	if (binding === "connections" && isConnectionChange(method)) {
		try {
			const { action: _, ...input } = parseConnectionCall(method, args[0]);
			return { ok: true, args: [input] };
		} catch (error) {
			return { ok: false, error: callFailureText(error) };
		}
	}
	if (binding === "workspaces")
		try {
			const { method: _method, ...input } = parseWorkspaceManagement(
				method,
				args[0],
			);
			return { ok: true, args: [input] };
		} catch (error) {
			return { ok: false, error: callFailureText(error) };
		}
	if (binding === "person" && method === "savePriorities") {
		const input = prioritiesInput(args[0]);
		return "error" in input
			? { ok: false, error: input.error }
			: { ok: true, args: [input] };
	}
	if (binding === "settings") {
		const input = settingsInput(method, args[0]);
		return "error" in input
			? { ok: false, error: input.error }
			: { ok: true, args: [input.input] };
	}
	if (binding === "team" && method === "change") {
		const request = WorkspaceTeamChangeSchema.safeParse(args[0]);
		if (!request.success)
			return { ok: false, error: callFailureText(request.error) };
		return { ok: true, args: [request.data] };
	}
	if (binding === "team" && method === "changeAccess") {
		const request = WorkspaceTeamAccessSchema.safeParse(args[0]);
		if (!request.success)
			return { ok: false, error: callFailureText(request.error) };
		// The person decides on the card, so the card must show all of it.
		if (boundedEventInput(request.data) !== request.data)
			return {
				ok: false,
				error:
					"This change is too long to show on the review card. Shorten it, or send the person to the skill's page.",
			};
		return { ok: true, args: [request.data] };
	}
	if (binding !== "work" || method !== "respondInteraction")
		return { ok: true, args };
	const answer = WorkspaceWorkAnswerSchema.safeParse(args[0]);
	if (!answer.success || boundedEventInput(answer.data) !== answer.data)
		return {
			ok: false,
			error:
				"Give the request ID, its current version and an answer short enough to show on the review card.",
		};
	return { ok: true, args: [answer.data] };
}

// Running an app step that only reads counts as a read, not a change.
export function appOperationEffect(
	target: Record<string, unknown>,
	input: unknown,
) {
	const { appId, name } = (input ?? {}) as {
		appId?: string;
		name?: string;
	};
	const operations = target.operations;
	if (typeof operations !== "function") return undefined;
	return (
		operations as (input: unknown) => Promise<{
			operations: Array<{ name: string; effect: "read" | "write" }>;
		}>
	)({ appId })
		.then((app) => app.operations.find((op) => op.name === name)?.effect)
		.catch(() => undefined);
}
