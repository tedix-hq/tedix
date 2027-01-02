import { CallNotApplied, parseInput } from "../call-failure";
import {
	GUEST_BROWSER_TOOLS,
	GUEST_CRON_TOOL,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import {
	isMachineCommandControl,
	isMachineTerminalControl,
	isMachineWriteTool,
} from "@tedix/api-contract/schemas/machine-tool-names";
import { MACHINE_RETRY_PRIVATE_WORKSPACE } from "@tedix/api-contract/schemas/workspace-machine";
import type { WorkspaceSettingsOperation } from "@tedix/api-contract/schemas/workspace-settings";
import type { TrackWorkDraft } from "@tedix/api-contract/schemas/workspace-work-chat";
import {
	type WorkspaceWorkAction,
	WorkspaceWorkActionSchema,
} from "@tedix/api-contract/schemas/workspace-work-action";
import {
	WorkspaceWorkAnswerSchema,
	WorkspaceWorkInboxPageSchema,
} from "@tedix/api-contract/schemas/workspace-work-inbox";
import { withoutWorkFigures } from "@tedix/api-contract/utils/work-billing-notes";
import type { BindingDeps } from "../bindings";
import {
	COMMAND_READ_RESOURCE,
	COMPUTER_READ_RESOURCE,
	MACHINE_WRITE_RESOURCE,
	TEDI_TOOL_RESOURCE,
	toolAlwaysAsks,
	tediSchedulerAction,
} from "../approval-modes";
import {
	ASK_UNAVAILABLE,
	CHAT_UNAVAILABLE,
	MOVE_UNAVAILABLE,
	PART_UNAVAILABLE,
	READ_UNAVAILABLE,
} from "../chat";
import type {
	CreateWorkInput,
	WorkListOptions,
	WorkspaceRunPort,
} from "../data-port";
import { MACHINE_UNAVAILABLE, type workspaceMachine } from "../machine";
import { PERSON_UNAVAILABLE } from "../person";
import {
	type PrioritiesInput,
	PRIORITIES_UNAVAILABLE,
} from "../person-priorities";
import { SETTINGS_UNAVAILABLE } from "../person-settings";
import { isReadOnlyCommand } from "../read-only-commands";
import { TEAM_UNAVAILABLE } from "../team";
import { TEDI_UNAVAILABLE } from "../tedi";
import { OrganizationReadSchema } from "@tedix/api-contract/schemas/workspace-organization";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { DiagnosticsReadSchema } from "@tedix/api-contract/schemas/workspace-diagnostics";
import { USAGE_UNAVAILABLE } from "../usage-limits";
import { readGithubCommit } from "../github-commit";
import { approvalDomain, checkWebUrl } from "../web";
import type { bindingCommon } from "./common";

type BindingCommon = ReturnType<typeof bindingCommon>;

/** Refuses a shared question the product would refuse, before anyone is asked. */
function checkSharedQuestion(input: unknown) {
	const { firstUserId, questionGroup } = (input ?? {}) as {
		firstUserId?: unknown;
		questionGroup?: { additionalUserIds?: unknown };
	};
	const others = questionGroup?.additionalUserIds;
	const named = [firstUserId, ...(Array.isArray(others) ? others : [])]
		.filter((id): id is string => typeof id === "string")
		.map((id) => id.trim())
		.filter(Boolean);
	if (new Set(named).size < 2)
		throw new CallNotApplied(
			"Add another teammate. A question for teammates needs at least two different people: one in firstUserId and at least one other in questionGroup.additionalUserIds.",
		);
	if (new Set(named).size < named.length)
		throw new CallNotApplied("Name each person only once.");
	parseInput(WorkspaceWorkActionSchema, {
		...(input as object),
		type: "question.askTeammates",
	});
}

export function buildWorkBinding(deps: BindingDeps, common: BindingCommon) {
	const data = deps.data;

	const runPort = () => {
		if (!deps.runs)
			throw new CallNotApplied("Coding runs are available in workspace chat");
		return deps.runs;
	};
	/** One reviewed change, checked against this chat's reach, then run by the API. */
	const workAction = async (
		type: WorkspaceWorkAction["type"],
		input: unknown,
	) => {
		if (!deps.workAction)
			throw new CallNotApplied(
				"A person must ask for this change in workspace chat",
			);
		const action = parseInput(WorkspaceWorkActionSchema, {
			...(input as object),
			type,
		});
		await runPort().checkWorkAction(action);
		const result = await deps.workAction(action);
		if (
			(type === "skill.run" || type === "request.snooze") &&
			result &&
			typeof result === "object" &&
			"notApplied" in result &&
			typeof result.notApplied === "string"
		)
			throw new CallNotApplied(result.notApplied);
		return result;
	};
	const work = {
		listInteractions: async (page?: unknown) => {
			if (!deps.workInbox || !deps.workInboxSender)
				throw new CallNotApplied(
					"Work requests are available only in your own private workspace.",
				);
			return withoutWorkFigures(
				await deps.workInbox({
					...deps.workInboxSender,
					action: "list",
					page: WorkspaceWorkInboxPageSchema.parse(page ?? {}),
				}),
			);
		},
		respondInteraction: (answer: unknown) => {
			if (!deps.workInbox || !deps.workInboxSender)
				throw new CallNotApplied(
					"Work requests are available only in your own private workspace.",
				);
			return deps.workInbox({
				...deps.workInboxSender,
				action: "answer",
				answer: WorkspaceWorkAnswerSchema.parse(answer),
			});
		},
		askTeammates: (input: unknown) =>
			workAction("question.askTeammates", input),
		readTeammateReplies: (input: unknown) =>
			workAction("question.replies", input),
		recordTeammateDecision: (input: unknown) =>
			workAction("question.recordChoice", input),
		listImportGroups: (input: unknown) =>
			workAction("taskImport.groups", input),
		importTasks: (input: unknown) => workAction("taskImport.save", input),
		editComment: (input: unknown) => workAction("comment.edit", input),
		deleteComment: (input: unknown) => workAction("comment.delete", input),
		relations: (workItemId: string) =>
			workAction("relations.list", { workItemId }),
		addRelation: (input: unknown) => workAction("relation.add", input),
		removeRelation: (input: unknown) => workAction("relation.remove", input),
		setParent: (input: unknown) => workAction("parent.set", input),
		snooze: (input: unknown) => workAction("item.snooze", input),
		updateProject: (input: unknown) => workAction("project.update", input),
		goalMeasurement: (input: unknown) =>
			workAction("goal.measurement.read", input),
		updateGoalMeasurement: (input: unknown) =>
			workAction("goal.measurement.update", input),
		archiveProject: (input: unknown) => workAction("project.archive", input),
		restoreProject: (input: unknown) => workAction("project.restore", input),
		pauseFactory: (input: unknown) => workAction("factory.pause", input),
		resumeFactory: (input: unknown) => workAction("factory.resume", input),
		runSkill: (input: unknown) => workAction("skill.run", input),
		cancel: (input: unknown) => workAction("item.cancel", input),
		handIn: (input: unknown) => workAction("item.handIn", input),
		snoozeRequest: (input: unknown) => workAction("request.snooze", input),
		createProject: (input: unknown) => workAction("project.create", input),
		createFactory: (input: unknown) => workAction("factory.create", { input }),
		archiveFactory: (input: unknown) => workAction("factory.archive", input),
		linkSkill: (input: unknown) => workAction("skill.link", input),
		unlinkSkill: (input: unknown) => workAction("skill.unlink", input),
		calendarCoordinators: () => workAction("calendar.list", {}),
		listCalendars: (account: unknown) =>
			workAction("calendar.calendars", { account }),
		configureCalendars: (input: unknown) =>
			workAction("calendar.configure", { input }),
		previewCalendars: (input: unknown) => workAction("calendar.preview", input),
		previewCalendarCorrections: (input: unknown) =>
			workAction("calendar.previewCompensation", input),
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
		get: (workItemId: string, fileOffset?: number) =>
			runPort().getWork(workItemId, fileOffset),
		openFile: (input: { workItemId: string; fileId: string }) => {
			if (!deps.openWorkFile)
				throw new CallNotApplied("Task files are available in workspace chat");
			return deps.openWorkFile(input);
		},
		insights: (input: unknown) => runPort().workInsights(input),
		searchContent: (input: unknown) => runPort().searchWorkContent(input),
		link: (workItemId: string) => {
			if (!deps.linkWork)
				throw new CallNotApplied("Work links are available in workspace chat");
			return deps.linkWork(workItemId);
		},
		follow: (input: unknown) => {
			if (!deps.followWork)
				throw new CallNotApplied(
					"A person must ask to follow Work in this chat",
				);
			return deps.followWork(input);
		},
		unfollow: (input: unknown) => {
			if (!deps.unfollowWork)
				throw new CallNotApplied(
					"A person must ask to stop following Work in this chat",
				);
			return deps.unfollowWork(input);
		},
		watchComment: (input: unknown) => {
			if (!deps.watchWorkComment)
				throw new CallNotApplied(
					"A person must request this watch from this chat",
				);
			return deps.watchWorkComment(input);
		},
		cancelCommentWatch: (input: unknown) => {
			if (!deps.cancelWorkCommentWatch)
				throw new CallNotApplied(
					"A person must request cancellation from this chat",
				);
			return deps.cancelWorkCommentWatch(input);
		},
		offer: (draft: TrackWorkDraft) => {
			if (!deps.offerWork)
				throw new CallNotApplied("Work offers are available in workspace chat");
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
					throw new CallNotApplied(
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
		listGoals: () => runPort().listGoals(),
		listProjectGoals: (page?: unknown) => workAction("project.listGoals", page),
		startRun: async (input: Parameters<WorkspaceRunPort["startRun"]>[0]) => {
			if (input?.shipAndVerify && !deps.linkWork)
				throw new CallNotApplied(
					"A person must request ship and verify in a workspace conversation",
				);
			const { projectId, ...run } = await runPort().startRun(input);
			if (input.shipAndVerify && deps.linkWork) {
				const link = deps.linkWork;
				await link(run.workItemId)
					.catch(() => link(run.workItemId))
					.catch(() => {
						throw new Error(
							`Work started at ${run.url}, but this chat could not follow it. Use env.work.follow for this same ID. Do not start another run.`,
						);
					});
			}
			await deps.machine?.wakeRunner(
				{
					workItemId: run.workItemId,
					projectId,
					executor: run.executor,
				},
				!!input.shipAndVerify,
			);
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

	const gated = wrapBinding(work, {
		...common,
		resource: "work",
		methods: {
			listInteractions: { riskTier: "read", blastRadius: "none" },
			respondInteraction: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			askTeammates: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			readTeammateReplies: { riskTier: "read", blastRadius: "none" },
			recordTeammateDecision: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			list: { riskTier: "read", blastRadius: "none" },
			listOpen: { riskTier: "read", blastRadius: "none" },
			get: { riskTier: "read", blastRadius: "none" },
			openFile: { riskTier: "read", blastRadius: "none" },
			insights: { riskTier: "read", blastRadius: "none" },
			searchContent: { riskTier: "read", blastRadius: "none" },
			listImportGroups: { riskTier: "read", blastRadius: "none" },
			importTasks: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			link: { riskTier: "read", blastRadius: "none" },
			// Like a link, a follow only posts in this chat about Work it can open.
			follow: { riskTier: "read", blastRadius: "none" },
			unfollow: { riskTier: "read", blastRadius: "none" },
			watchComment: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			cancelCommentWatch: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			offer: { riskTier: "read", blastRadius: "none" },
			runs: { riskTier: "read", blastRadius: "none" },
			runnerHealth: { riskTier: "read", blastRadius: "none" },
			factoryHealth: { riskTier: "read", blastRadius: "none" },
			comment: { riskTier: "bounded_write", blastRadius: "single_resource" },
			accept: { riskTier: "bounded_write", blastRadius: "single_resource" },
			relations: { riskTier: "read", blastRadius: "none" },
			cancel: { riskTier: "high_impact_write", blastRadius: "single_resource" },
			handIn: { riskTier: "bounded_write", blastRadius: "single_resource" },
			snoozeRequest: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			createProject: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			createFactory: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			archiveFactory: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			linkSkill: { riskTier: "bounded_write", blastRadius: "single_resource" },
			unlinkSkill: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			calendarCoordinators: { riskTier: "read", blastRadius: "none" },
			listCalendars: { riskTier: "read", blastRadius: "none" },
			configureCalendars: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			previewCalendars: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			previewCalendarCorrections: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			editComment: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			deleteComment: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			addRelation: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			removeRelation: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			setParent: { riskTier: "bounded_write", blastRadius: "single_resource" },
			snooze: { riskTier: "bounded_write", blastRadius: "single_resource" },
			updateProject: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			goalMeasurement: { riskTier: "read", blastRadius: "none" },
			updateGoalMeasurement: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			archiveProject: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			restoreProject: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			pauseFactory: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			resumeFactory: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			runSkill: {
				riskTier: "high_impact_write",
				blastRadius: "single_resource",
			},
			listProjects: { riskTier: "read", blastRadius: "none" },
			listGoals: { riskTier: "read", blastRadius: "none" },
			listProjectGoals: { riskTier: "read", blastRadius: "none" },
			startRun: { riskTier: "bounded_write", blastRadius: "single_resource" },
			readRun: { riskTier: "read", blastRadius: "none" },
			sendRunMessage: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			stopRun: { riskTier: "bounded_write", blastRadius: "single_resource" },
			create: { riskTier: "bounded_write", blastRadius: "single_resource" },
		},
	});
	return {
		...gated,
		askTeammates: async (input: unknown) => {
			checkSharedQuestion(input);
			return gated.askTeammates(input);
		},
	};
}

export function buildWebBinding(deps: BindingDeps, common: BindingCommon) {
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
			if (!port)
				throw new CallNotApplied("Web pages can be read only in a chat turn");
			const domain = approvalDomain(checkWebUrl(url));
			if (!port.isDomainAllowed(domain))
				await webGate.fetch({ conversationId: port.conversationId, domain });
			return port.fetchPage(url as string);
		},
	};

	return wrapBinding(web, {
		...common,
		resource: "web",
		methods: { fetch: { riskTier: "read", blastRadius: "none" } },
	});
}

export function buildMachineBinding(deps: BindingDeps, common: BindingCommon) {
	const machinePort = () => {
		if (!deps.machine)
			throw new CallNotApplied(deps.machineUnavailable ?? MACHINE_UNAVAILABLE);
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
	const commandSummary = wrapBinding(
		{
			combineBackgroundResults: (input: { jobs?: unknown }) =>
				machinePort().combineBackgroundResults(input),
		},
		{
			...common,
			resource: "machine_summary",
			methods: {
				combineBackgroundResults: { riskTier: "read", blastRadius: "none" },
			},
		},
	);
	// A read-only command on the sender's own computer follows the approval
	// mode like any other read: it asks only under "Ask every time".
	const commandReadGate = wrapBinding(
		{ call: (input: MachineCall) => machinePort().call(input, true) },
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
	const commandOnlyReads = (input: MachineCall) => {
		const command = (input?.input as { command?: unknown } | undefined)
			?.command;
		return (
			deps.readOnlyCommands !== undefined &&
			input?.tool === "run_command" &&
			typeof command === "string" &&
			isReadOnlyCommand(command, deps.readOnlyCommands)
		);
	};
	const machine = {
		async list(filter?: { tool?: "browser_tab" }) {
			if (deps.machineUnavailable && filter?.tool !== "browser_tab")
				throw new CallNotApplied(deps.machineUnavailable);
			return machinePort().list(
				filter?.tool === "browser_tab" ? filter : undefined,
			);
		},
		combineBackgroundResults: commandSummary.combineBackgroundResults,
		call: async (input: MachineCall) => {
			if (deps.machineUnavailable && input?.tool !== "browser_tab")
				throw new CallNotApplied(deps.machineUnavailable);
			const port = machinePort();
			// The API rechecks machine ownership and Desktop checks the sender.
			// The tab still asks before consequential site actions.
			if (port.browserReadRequested(input)) return port.call(input);
			const retry = input?.retryOnReconnect === true;
			if (retry && deps.computerReadsAsk)
				throw new CallNotApplied(MACHINE_RETRY_PRIVATE_WORKSPACE);
			// The API checks that the original command or terminal belongs to this requester.
			if (
				isMachineCommandControl(input?.tool) ||
				isMachineTerminalControl(input?.tool)
			)
				return port.call(input);
			// An investigation that cannot start says why before anyone is asked.
			const blocked = await port.blockedInvestigation(input);
			if (blocked) return blocked;
			const write =
				typeof input?.tool === "string" && isMachineWriteTool(input.tool);
			// A call that cannot run is refused here, before anyone is asked.
			if (write || deps.computerReadsAsk) await port.assertCanRun(input);
			if (write && commandOnlyReads(input)) {
				if (await port.isOwn(input.machine))
					return { ...(await commandReadGate.call(input)), ranAs: "read" };
				if (retry)
					throw new CallNotApplied(
						"To retry after reconnecting, the computer must be signed in to Tedix with the same account you use in this chat. Check the sign-in on your computer and ask again.",
					);
			}
			if (retry)
				throw new CallNotApplied(
					"Reconnect retry works only for a background command your organization allows as read-only. Ask for plain date, uptime, or tedix --version with no extra arguments or folder.",
				);
			return write ? machineWriteGate.call(input) : machineReadGate.call(input);
		},
		read: (input: { callId?: unknown }) => machinePort().read(input),
	};

	return wrapBinding(machine, {
		...common,
		resource: "machine",
		methods: {
			list: { riskTier: "read", blastRadius: "none" },
			// A read tool, or the check before the gate above holds a write.
			call: { riskTier: "read", blastRadius: "none" },
			read: { riskTier: "read", blastRadius: "none" },
		},
	});
}

export function buildOrganizationBinding(
	deps: BindingDeps,
	common: BindingCommon,
) {
	const run = (input: unknown) => {
		if (!deps.organizationRead)
			throw new CallNotApplied("Ask directly in your own private workspace.");
		return deps.organizationRead(parseInput(OrganizationReadSchema, input));
	};
	const policy = { riskTier: "read", blastRadius: "none" } as const;
	const readMemory = async (
		action: "searchMemory" | "openMemory",
		input: unknown,
	) => {
		const data = JSON.stringify(await run({ ...(input as object), action }));
		return { data: wrapUntrustedInput(data, "organization_memory") };
	};
	return wrapBinding(
		{
			searchMemory: (input: unknown) => readMemory("searchMemory", input),
			openMemory: (input: unknown) => readMemory("openMemory", input),
			getPurpose: () => run({ action: "getPurpose" }),
			listPurposeRevisions: (limit?: number) =>
				run({ action: "listPurposeRevisions", limit }),
			getGovernance: () => run({ action: "getGovernance" }),
			listApprovalRules: () => run({ action: "listApprovalRules" }),
			listRules: (filters: unknown = {}) =>
				run({ action: "listRules", filters }),
			searchAudit: (filters: unknown = {}) =>
				run({ action: "searchAudit", filters }),
		},
		{
			...common,
			resource: "organization",
			methods: {
				searchMemory: policy,
				openMemory: policy,
				getPurpose: policy,
				listPurposeRevisions: policy,
				getGovernance: policy,
				listApprovalRules: policy,
				listRules: policy,
				searchAudit: policy,
			},
		},
	);
}
export function buildDiagnosticsBinding(
	deps: BindingDeps,
	common: BindingCommon,
) {
	const run = (input: unknown) => {
		if (!deps.diagnosticsRead)
			throw new CallNotApplied("Ask directly in your own private workspace.");
		return deps.diagnosticsRead(parseInput(DiagnosticsReadSchema, input));
	};
	const policy = { riskTier: "read", blastRadius: "none" } as const;
	return wrapBinding(
		{
			getAppSummary: (filters: unknown = {}) =>
				run({ action: "getAppSummary", filters }),
			getAppFreshness: (filters: unknown = {}) =>
				run({ action: "getAppFreshness", filters }),
			listToolMetrics: (filters: unknown = {}) =>
				run({ action: "listToolMetrics", filters }),
			getAppTimeSeries: (filters: unknown = {}) =>
				run({ action: "getAppTimeSeries", filters }),
			getValidationHealth: (filters: unknown = {}) =>
				run({ action: "getValidationHealth", filters }),
			getWidgetHealth: (filters: unknown = {}) =>
				run({ action: "getWidgetHealth", filters }),
			getCaptureHealth: (filters: unknown = {}) =>
				run({ action: "getCaptureHealth", filters }),
			getReplyDraftAcceptance: (filters: unknown = {}) =>
				run({ action: "getReplyDraftAcceptance", filters }),
			getLessonEffectiveness: (filters: unknown = {}) =>
				run({ action: "getLessonEffectiveness", filters }),
			getRunnerThroughput: (filters: unknown = {}) =>
				run({ action: "getRunnerThroughput", filters }),
			getFactLifecycle: (filters: unknown = {}) =>
				run({ action: "getFactLifecycle", filters }),
			getProducerQuality: (filters: unknown = {}) =>
				run({ action: "getProducerQuality", filters }),
			listGrowthSnapshots: (filters: unknown = {}) =>
				run({ action: "listGrowthSnapshots", filters }),
			listEvaluations: (filters: unknown = {}) =>
				run({ action: "listEvaluations", filters }),
			listEvaluationRuns: (filters: unknown = {}) =>
				run({ action: "listEvaluationRuns", filters }),
			getEvaluationRun: (filters: unknown = {}) =>
				run({ action: "getEvaluationRun", filters }),
			checkMcpHealth: (filters: unknown = {}) =>
				run({ action: "checkMcpHealth", filters }),
		},
		{
			...common,
			resource: "diagnostics",
			methods: {
				getAppSummary: policy,
				getAppFreshness: policy,
				listToolMetrics: policy,
				getAppTimeSeries: policy,
				getValidationHealth: policy,
				getWidgetHealth: policy,
				getCaptureHealth: policy,
				getReplyDraftAcceptance: policy,
				getLessonEffectiveness: policy,
				getRunnerThroughput: policy,
				getFactLifecycle: policy,
				getProducerQuality: policy,
				listGrowthSnapshots: policy,
				listEvaluations: policy,
				listEvaluationRuns: policy,
				getEvaluationRun: policy,
				checkMcpHealth: policy,
			},
		},
	);
}
export function buildUsageBinding(deps: BindingDeps, common: BindingCommon) {
	const usage = {
		limits: () => {
			if (!deps.usageLimits) throw new CallNotApplied(USAGE_UNAVAILABLE);
			return deps.usageLimits();
		},
	};

	return wrapBinding(usage, {
		...common,
		resource: "usage",
		methods: { limits: { riskTier: "read", blastRadius: "none" } },
	});
}

export function buildPersonBinding(deps: BindingDeps, common: BindingCommon) {
	const person = {
		memory: (input?: { query?: unknown; limit?: unknown }) => {
			if (!deps.person) throw new CallNotApplied(PERSON_UNAVAILABLE);
			return deps.person.memory(input);
		},
		priorities: () => {
			if (!deps.priorities) throw new CallNotApplied(PRIORITIES_UNAVAILABLE);
			return deps.priorities();
		},
		savePriorities: (input: PrioritiesInput) => {
			if (!deps.savePriorities)
				throw new CallNotApplied(PRIORITIES_UNAVAILABLE);
			return deps.savePriorities(input);
		},
	};

	return wrapBinding(person, {
		...common,
		resource: "person",
		methods: {
			memory: { riskTier: "read", blastRadius: "none" },
			priorities: { riskTier: "read", blastRadius: "none" },
			savePriorities: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
		},
	});
}

export function buildSettingsBinding(deps: BindingDeps, common: BindingCommon) {
	const run =
		(operation: WorkspaceSettingsOperation) => async (input: unknown) => {
			if (!deps.settings) throw new CallNotApplied(SETTINGS_UNAVAILABLE);
			return deps.settings(operation, input);
		};
	const change = {
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	} as const;
	return wrapBinding(
		{
			read: run("read"),
			updateProfile: run("updateProfile"),
			updatePreferences: run("updatePreferences"),
			manageRule: run("manageRule"),
			setRoutingMode: run("setRoutingMode"),
			setNewChatModel: run("setNewChatModel"),
			setChatModels: run("setChatModels"),
			setRoutingProfile: run("setRoutingProfile"),
			promoteAgentVersion: run("promoteAgentVersion"),
			requestSupport: run("requestSupport"),
		},
		{
			...common,
			resource: "settings",
			methods: {
				read: { riskTier: "read", blastRadius: "none" },
				updateProfile: change,
				updatePreferences: change,
				// These always wait on a card: `HUMAN_ONLY` in approval-modes.ts.
				manageRule: change,
				setRoutingMode: change,
				setNewChatModel: change,
				setChatModels: change,
				setRoutingProfile: change,
				promoteAgentVersion: change,
				requestSupport: change,
			},
		},
	);
}

export function buildTeamBinding(deps: BindingDeps, common: BindingCommon) {
	const port = () => {
		if (!deps.team) throw new CallNotApplied(TEAM_UNAVAILABLE);
		return deps.team;
	};
	return wrapBinding(
		{
			read: (input: unknown) => port().read(input),
			change: (input: unknown) => port().change(input),
			changeAccess: (input: unknown) => port().changeAccess(input),
		},
		{
			...common,
			resource: "team",
			methods: {
				read: { riskTier: "read", blastRadius: "none" },
				change: { riskTier: "bounded_write", blastRadius: "single_resource" },
				// HUMAN_ONLY in approval-modes.ts: a person decides it in every mode.
				changeAccess: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		},
	);
}

export function buildTediBinding(deps: BindingDeps, common: BindingCommon) {
	const tediPort = () => {
		if (!deps.tedi) throw new CallNotApplied(TEDI_UNAVAILABLE);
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
					throw new CallNotApplied(
						"This browser call needs its own chat approval.",
					);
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
		githubCommit: (url: string) => readGithubCommit(tediPort(), url),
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

	return wrapBinding(tedi, {
		...common,
		resource: "tedi_tool",
		methods: {
			githubCommit: { riskTier: "read", blastRadius: "none" },
			list: { riskTier: "read", blastRadius: "none" },
			describe: { riskTier: "read", blastRadius: "none" },
			call: { riskTier: "read", blastRadius: "none" },
		},
	});
}

export function buildChatBinding(deps: BindingDeps, common: BindingCommon) {
	const chat = {
		remind: (input: unknown) => schedules().remind(input),
		scheduleTask: (input: unknown) => schedules().scheduleTask(input),
		listChats: (input?: unknown) => chatManagement().listChats(input),
		organize: (input: unknown) => chatManagement().organize(input),
		listGroups: () => chatManagement().groups(),
		changeGroups: (input: unknown) => chatManagement().changeGroups(input),
		listNotifications: (input?: unknown) =>
			chatManagement().attention("notifications", input),
		unread: (input?: unknown) => chatManagement().attention("unread", input),
		markRead: (input?: unknown) =>
			chatManagement().attention("mark_read", input),
		markInboxUpdatesRead: (input: unknown) =>
			chatManagement().attention("mark_updates_read", input),
		setChatNotifications: (input: unknown) =>
			chatManagement().attention("chat_notifications", input),
		resourceNews: (input: unknown) =>
			chatManagement().attention("resource_news", input),
		setResourceNews: (input: unknown) =>
			chatManagement().attention("set_resource_news", input),
		notificationSettings: () => chatManagement().attention("settings"),
		mute: (input: unknown) => chatManagement().attention("mute", input),
		sendTestNotification: () => chatManagement().attention("test_notification"),
		listPins: () => chatManagement().list(),
		listMessagePins: () => messagePins().list(),
		pinMessage: (input: unknown) => messagePins().pin(input),
		unpinMessage: (input: { id?: unknown }) => messagePins().unpin(input?.id),
		unpin: (input: { id?: unknown }) => chatManagement().unpin(input?.id),
		listSchedules: () => schedules().listSchedules(),
		cancelSchedule: (input: unknown) => schedules().cancelSchedule(input),
		updateSchedule: (input: unknown) => schedules().updateSchedule(input),
		pauseSchedule: (input: unknown) => schedules().pauseSchedule(input),
		resumeSchedule: (input: unknown) => schedules().resumeSchedule(input),
		runScheduleNow: (input: unknown) => schedules().runScheduleNow(input),
		ask: (input: unknown) => {
			if (!deps.chat) throw new CallNotApplied(ASK_UNAVAILABLE);
			return deps.chat.ask(input);
		},
		handTo: (input: { tedi?: unknown; message?: unknown }) => {
			if (!deps.chat) throw new CallNotApplied(CHAT_UNAVAILABLE);
			return deps.chat.handTo(input);
		},
		handPart: (input: { tedi?: unknown; part?: unknown }) => {
			if (!deps.chat) throw new CallNotApplied(PART_UNAVAILABLE);
			return deps.chat.handPart(input);
		},
		readChat: (input: { link?: unknown }) => {
			if (!deps.chat) throw new CallNotApplied(READ_UNAVAILABLE);
			return deps.chat.readChat(input);
		},
		destinations: (input?: { name?: string }) => {
			if (!deps.chat) throw new CallNotApplied(MOVE_UNAVAILABLE);
			return deps.chat.destinations(input);
		},
		proposeMove: (input: {
			workspaceId?: unknown;
			reason?: unknown;
			chatId?: unknown;
		}) => {
			if (!deps.chat) throw new CallNotApplied(MOVE_UNAVAILABLE);
			return deps.chat.proposeMove(input);
		},
	};

	function chatManagement() {
		if (!deps.chatManagement)
			throw new CallNotApplied(
				"Chat changes require a direct message in a private workspace.",
			);
		return deps.chatManagement;
	}
	function messagePins() {
		if (!deps.messagePins)
			throw new CallNotApplied(
				"Pinned messages need a message a signed-in person sent directly in this conversation.",
			);
		return deps.messagePins;
	}
	function schedules() {
		if (!deps.chatSchedules)
			throw new CallNotApplied(
				"Chat schedules need a message a signed-in person sent directly in this conversation.",
			);
		return deps.chatSchedules;
	}

	return wrapBinding(chat, {
		...common,
		resource: "chat",
		methods: {
			remind: { riskTier: "bounded_write", blastRadius: "single_resource" },
			scheduleTask: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			listChats: { riskTier: "read", blastRadius: "none" },
			organize: { riskTier: "bounded_write", blastRadius: "single_resource" },
			listGroups: { riskTier: "read", blastRadius: "none" },
			changeGroups: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			listNotifications: { riskTier: "read", blastRadius: "none" },
			unread: { riskTier: "read", blastRadius: "none" },
			markRead: { riskTier: "bounded_write", blastRadius: "single_resource" },
			markInboxUpdatesRead: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			setChatNotifications: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			resourceNews: { riskTier: "read", blastRadius: "none" },
			setResourceNews: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			notificationSettings: { riskTier: "read", blastRadius: "none" },
			mute: { riskTier: "bounded_write", blastRadius: "single_resource" },
			sendTestNotification: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			listPins: { riskTier: "read", blastRadius: "none" },
			listMessagePins: { riskTier: "read", blastRadius: "none" },
			pinMessage: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			unpinMessage: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			unpin: { riskTier: "bounded_write", blastRadius: "single_resource" },
			listSchedules: { riskTier: "read", blastRadius: "none" },
			cancelSchedule: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			updateSchedule: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			pauseSchedule: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			resumeSchedule: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			runScheduleNow: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			ask: { riskTier: "read", blastRadius: "none" },
			handTo: { riskTier: "read", blastRadius: "none" },
			// The tedi's own calls ask in this chat's approval mode.
			handPart: { riskTier: "read", blastRadius: "none" },
			readChat: { riskTier: "read", blastRadius: "none" },
			destinations: { riskTier: "read", blastRadius: "none" },
			// Only puts a card in the chat; the person's click is what moves it.
			proposeMove: { riskTier: "read", blastRadius: "none" },
		},
	});
}
