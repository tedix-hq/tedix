import { WorkspaceDO as ShippedWorkspace } from "../src/index";
import type { WorkspaceChatModelChoice } from "@tedix/api-contract/schemas/model-catalog";
import type {
	WorkspaceChatActionRequest,
	WorkspaceChatActionResult,
} from "@tedix/api-contract/schemas/workspace-chat-action";
import type { WorkspaceGenerateImage } from "@tedix/api-contract/schemas/workspace-image";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
} from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	WorkspaceDiscardAppDraft,
	WorkspacePublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type { DocumentTransferPackage } from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import type { WorkspaceChangeInput } from "@tedix/api-contract/schemas/workspace-feed";
import type { WorkspaceManagementRequest } from "@tedix/api-contract/schemas/workspace-management";
import type { WorkspaceManagementService } from "../src/workspace-management";
/**
 * Test worker: the real WorkspaceDO with a scripted model instead of the AI
 * Gateway, plus a stand-in for the tedi object a guest turn asks for.
 */
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { GuestBrowserViewer } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { WorkspaceUsage } from "../src/workspace-activity-projection";
import { DurableObject } from "cloudflare:workers";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { Message, StopReason } from "@earendil-works/pi-ai";
import { WorkspaceDO as ProductionWorkspaceDO } from "../src/do";
import { ACTIVE_PI_TURN } from "../src/workspace-pi-checkpoint";
import { WorkspacePiFacet as ProductionWorkspacePiFacet } from "../src/workspace-pi-facet";
import { deferredObject } from "../src/deferred-object";
import type { TurnPlan } from "../src/workspace-plan-types";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { SANDBOX_TIMEOUT_MS } from "../src/sandbox";
import type { WorkspaceEnv, WorkspaceScope } from "../src/env";
import type { ModelPort } from "../src/model";
import type { BackgroundModelRoute } from "../src/model-catalog";
import type { ScriptReplay } from "../src/runtime";
import { CONTINUE_AFTER_REVIEW_TOOL, RUN_CODE_TOOL } from "../src/prompt";
import type { AccountService } from "../src/accounts";
import type { MachineService } from "../src/machine";
import type { PersonService } from "../src/person";
import type { SettingsService } from "../src/person-settings";
import type { WorkspaceTeamInput } from "@tedix/api-contract/schemas/workspace-team";
import type { TeamService } from "../src/team";
import type { UsageService } from "../src/usage-limits";
import type { WorkspaceSettingsInput } from "@tedix/api-contract/schemas/workspace-settings";
import type {
	WorkspaceUsageLimitsInput,
	WorkspaceUsageLimitsResult,
} from "@tedix/api-contract/schemas/billing-usage-limits";
import type { WorkspacePersonMemoryInput } from "@tedix/api-contract/schemas/workspace-person-memory";
import type {
	WorkspaceMachineInput,
	WorkspaceMachineResult,
} from "@tedix/api-contract/schemas/workspace-machine";
import type {
	WorkspaceConnectionSetupInput,
	WorkspaceConnectionSetupResult,
} from "@tedix/api-contract/schemas/workspace-connection-setup";
import type {
	WorkspaceConnectionDecisionInput,
	WorkspaceConnectionReadInput,
	WorkspaceConnectionReadResult,
} from "@tedix/api-contract/schemas/workspace-connection-read";

export { WorkspaceBindingLoopback } from "../src/workspace-binding-loopback";
export { OrganizationLogStore } from "../src/organization-log";
export { OrganizationInteractionStore } from "../src/organization-interaction-store";
export { InternalEntrypoint, WorkspaceSandboxRunner } from "../src/index";

/** The shipped class in a namespace of its own, which it checks its ID against. */
export class ShippedWorkspaceDO extends ShippedWorkspace {
	constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
		const { SHIPPED_WORKSPACE } = env as WorkspaceEnv & {
			SHIPPED_WORKSPACE: WorkspaceEnv["WORKSPACE"];
		};
		super(ctx, { ...env, WORKSPACE: SHIPPED_WORKSPACE });
	}
}

export type ScriptStep =
	| {
			outcomes: { task: string; status: string; evidence: string }[];
			tokensPerSecond?: number;
	  }
	| { code: string; tokensPerSecond?: number; pauseAfterToolStart?: boolean }
	| { waitForApprovalId: string; reply: string; tokensPerSecond?: number }
	| {
			text: string;
			stopReason?: StopReason;
			tokensPerSecond?: number;
			expectedImage?: string;
			expectedImageRole?: "user" | "toolResult";
			expectedPreviousReply?: string;
	  };

export function workSubscriptionKey(
	conversationId: string,
	workItemId: string,
) {
	return `test:workSubscription:${conversationId}:${workItemId}`;
}

export class WorkspaceDO extends ProductionWorkspaceDO {
	useManualAlarms(scope: WorkspaceScope) {
		this.bindScope(scope);
		this.ctx.storage.kv.put("test:manualAlarms", true);
	}

	private alarmRun: Promise<unknown> | undefined;

	/** Settles with the latest alarm run, which workerd may have started itself. */
	async alarmFinished() {
		await this.alarmRun;
	}

	/**
	 * Applies the mode a test seeded as the sender's pick for the chat, so a
	 * test need not pick one through the socket first. A pick the test made
	 * itself afterwards is left alone.
	 */
	override async sendTurn(
		...[scope, input, displayText]: Parameters<
			ProductionWorkspaceDO["sendTurn"]
		>
	) {
		const kv = this.ctx.storage.kv;
		const seeded =
			input.actorKind === "user"
				? kv.get<string>(`test:approval-mode:${input.actorId}`)
				: undefined;
		if (!seeded) return super.sendTurn(scope, input, displayText);
		const conversationId =
			input.conversationId ?? input.newConversationId ?? crypto.randomUUID();
		const key = `approval-mode:${conversationId}:${input.actorId}`;
		const applied = `test:applied-${key}`;
		const current = kv.get<string>(key);
		if (current === undefined || current === kv.get<string>(applied)) {
			kv.put(key, seeded);
			kv.put(applied, seeded);
		}
		return super.sendTurn(
			scope,
			input.conversationId
				? input
				: { ...input, newConversationId: conversationId },
			displayText,
		);
	}

	override async alarm(info?: AlarmInvocationInfo) {
		// workerd supplies invocation info; runDurableObjectAlarm calls without it.
		if (info && this.ctx.storage.kv.get("test:manualAlarms")) return;
		const run = super.alarm(info);
		this.alarmRun = run.catch(() => undefined);
		await run;
	}

	protected override async excludedWorkspaceWorkProject(
		input: Parameters<ProductionWorkspaceDO["excludedWorkspaceWorkProject"]>[0],
	) {
		return input.viewerRole === "owner" || input.viewerRole === "admin"
			? undefined
			: this.ctx.storage.kv.get<string>("test:excludedWorkProject");
	}

	excludeWorkProject(scope: WorkspaceScope, projectId: string) {
		this.bindScope(scope);
		this.ctx.storage.kv.put("test:excludedWorkProject", projectId);
	}

	protected override async subscribeConversationToWork(
		link: ConversationWorkLink,
	) {
		await this.ctx.storage.put(
			workSubscriptionKey(link.conversationId, link.workItemId),
			link,
		);
	}

	protected override async pushActivity(scope: WorkspaceScope) {
		if (await this.ctx.storage.get("test:pushFailure"))
			throw new Error("Injected push outage");
		await this.ctx.storage.put("test:pushedScope", scope);
		return { workspaces: 1, notified: 1 };
	}

	#script: ScriptStep[] = [];
	/** Steps the workspace itself used, before Pi took over the turn. */
	#ownCalls = 0;
	#nextModelError: string | undefined;
	#projectionFailures = 0;
	#loseTransferReply = false;
	#interruptedSave: Promise<void> | undefined;
	/** The crash comes before the answer, as when the real save is cut off. */
	override async beginWorkspacePiModelCall(
		...args: Parameters<ProductionWorkspaceDO["beginWorkspacePiModelCall"]>
	) {
		const queued = await super.beginWorkspacePiModelCall(...args);
		await this.#interruptedSave;
		return queued;
	}
	override saveTurnProgress(
		...args: Parameters<ProductionWorkspaceDO["saveTurnProgress"]>
	): void | Promise<void> {
		const interrupt = this.ctx.storage.kv.get<string>(
			"test:interruptTranscript",
		);
		const toolResult = args[2].messages.some(
			(message) => message.role === "toolResult",
		);
		if (!toolResult || !interrupt) return super.saveTurnProgress(...args);
		// Once: the recovered turn saves the same result again.
		this.ctx.storage.kv.delete("test:interruptTranscript");
		if (interrupt === "after") super.saveTurnProgress(...args);
		this.#interruptedSave = this.ctx.storage
			.sync()
			.then(() => this.ctx.abort("Interrupted while saving a tool result"));
		return this.#interruptedSave;
	}
	failTransferReply(scope: WorkspaceScope) {
		this.bindScope(scope);
		this.#loseTransferReply = true;
	}
	override async importDocumentTransfer(
		scope: WorkspaceScope,
		payload: DocumentTransferPackage,
	) {
		await super.importDocumentTransfer(scope, payload);
		if (this.#loseTransferReply) {
			this.#loseTransferReply = false;
			throw new Error("Injected lost transfer reply");
		}
	}
	#actionHold: PromiseWithResolvers<void> | null = null;
	#actionFailure: "before" | "after" | null = null;
	#eventFailure: "before" | "after" | null = null;

	pruneChatLedger(scope: WorkspaceScope) {
		this.bindScope(scope);
		this.ctx.storage.sql.exec("DELETE FROM events");
	}

	failEventProjection(scope: WorkspaceScope, when: "before" | "after") {
		this.bindScope(scope);
		this.#eventFailure = when;
	}

	async disableActivityProjection(scope: WorkspaceScope) {
		this.bindScope(scope);
		await this.ctx.storage.put("test:disableActivityProjection", true);
	}

	protected override async projectEvent(event: WorkspaceChangeInput) {
		if (await this.ctx.storage.get("test:disableActivityProjection")) return;
		const failure = this.#eventFailure;
		this.#eventFailure = null;
		if (failure === "before")
			throw new Error("Injected event projection outage");
		await super.projectEvent(event);
		if (failure === "after")
			throw new Error("Injected lost event projection reply");
	}

	failNextProjection(scope: WorkspaceScope) {
		this.bindScope(scope);
		this.#projectionFailures = 1;
	}

	/** Keep action publication waiting until `releaseActionProjection`. */
	holdActionProjection(scope: WorkspaceScope) {
		this.bindScope(scope);
		this.#actionHold = Promise.withResolvers<void>();
	}

	releaseActionProjection() {
		this.#actionHold?.resolve();
		this.#actionHold = null;
	}

	failActionProjection(scope: WorkspaceScope, when: "before" | "after") {
		this.bindScope(scope);
		this.#actionFailure = when;
	}

	protected override async projectAction(
		scope: WorkspaceScope,
		record: ChangeRecord,
	) {
		if (await this.ctx.storage.get("test:disableActivityProjection")) return;
		await this.#actionHold?.promise;
		const failure = this.#actionFailure;
		this.#actionFailure = null;
		if (failure === "before")
			throw new Error("Injected action projection outage");
		await super.projectAction(scope, record);
		if (failure === "after")
			throw new Error("Injected lost action projection reply");
	}

	protected override async projectUsage(
		scope: WorkspaceScope,
		counts: WorkspaceUsage,
	) {
		if (await this.ctx.storage.get("test:disableActivityProjection")) return;
		return super.projectUsage(scope, counts);
	}

	retryProjections(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.alarm();
	}

	protected override async projectOutput(
		scope: WorkspaceScope,
		outputId: string,
	) {
		if (this.#projectionFailures > 0) {
			this.#projectionFailures -= 1;
			throw new Error("Injected projection outage");
		}
		return super.projectOutput(scope, outputId);
	}

	/** Script the next turn's model responses, in order. */
	scriptModel(scope: WorkspaceScope, steps: ScriptStep[]) {
		this.bindScope(scope);
		this.#script = steps;
		this.#ownCalls = 0;
		this.ctx.storage.kv.put("test:piScript", steps);
	}

	// Workspace tests never run a background model.
	protected override async backgroundModelRoute(): Promise<BackgroundModelRoute | null> {
		return null;
	}

	failNextModelCall(scope: WorkspaceScope, message: string) {
		this.bindScope(scope);
		this.#nextModelError = message;
	}

	/** `fresh` after a restart that brought its own script. */
	readPiScript(scope: WorkspaceScope) {
		this.bindScope(scope);
		const kv = this.ctx.storage.kv;
		const restarted = kv.get<ScriptStep[]>("test:restartScript");
		if (!this.#script.length && restarted) {
			kv.delete("test:restartScript");
			kv.put("test:piScript", restarted);
			return { steps: restarted, fresh: true };
		}
		return {
			steps: (kv.get<ScriptStep[]>("test:piScript") ?? []).slice(
				this.#ownCalls,
			),
			fresh: false,
		};
	}

	/** Records what a Pi model call read; returns the error it must fail with. */
	notePiModelCall(
		scope: WorkspaceScope,
		systemPrompt: string,
		userTexts: string[],
		context: string,
	): string | null {
		this.bindScope(scope);
		this.#modelContexts.push(context);
		this.#systemPrompts.push(systemPrompt);
		this.#modelCalls.push(userTexts);
		const error = this.#nextModelError ?? null;
		this.#nextModelError = undefined;
		return error;
	}

	notePiFacet(scope: WorkspaceScope, turnId: string, facetId: string) {
		this.bindScope(scope);
		const calls =
			this.ctx.storage.kv.get<Record<string, string>>("test:piFacetCalls") ??
			{};
		this.ctx.storage.kv.put("test:piFacetCalls", {
			...calls,
			[turnId]: facetId,
		});
	}

	async takePiInterruption(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.ctx.storage.delete("test:interruptPiScript");
	}

	#codeTimeoutMs: number | null = null;

	/** Wait this long for a code run instead of the usual limit. */
	limitCodeRuns(scope: WorkspaceScope, ms: number) {
		this.bindScope(scope);
		this.#codeTimeoutMs = ms;
	}

	readCodeTimeout(scope: WorkspaceScope): number {
		this.bindScope(scope);
		return this.#codeTimeoutMs ?? SANDBOX_TIMEOUT_MS;
	}

	protected override async refreshModelCatalog(): Promise<void> {}

	#accountResponses: WorkspaceConnectionReadResult[] = [];
	#accountCalls: Array<
		WorkspaceConnectionReadInput | WorkspaceConnectionDecisionInput
	> = [];

	scriptAccountReads(
		scope: WorkspaceScope,
		responses: WorkspaceConnectionReadResult[],
	) {
		this.bindScope(scope);
		this.#accountResponses = responses;
	}

	readAccountCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#accountCalls;
	}

	protected override accountService(): AccountService {
		return {
			readLinkedDrive: async () => {
				throw new Error("Unexpected Drive read");
			},
			readLinkedAccount: async (input) => {
				this.#accountCalls.push(input);
				const result = this.#accountResponses.shift();
				if (!result) throw new Error("Unexpected account read");
				return result;
			},
			decideLinkedAccountApproval: async (input) => {
				this.#accountCalls.push(input);
				if (input.by !== "approver")
					return {
						status: "refused",
						message: "Only the approver can decide.",
					};
				return { status: input.decision === "approve" ? "approved" : "denied" };
			},
		};
	}

	#machineResponses: WorkspaceMachineResult[] = [];
	#machineCalls: WorkspaceMachineInput[] = [];

	scriptMachine(scope: WorkspaceScope, responses: WorkspaceMachineResult[]) {
		this.bindScope(scope);
		this.#machineResponses = responses;
	}

	readMachineCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#machineCalls;
	}

	protected override machineService(): MachineService {
		return {
			useMachine: async (input) => {
				this.#machineCalls.push(input);
				const result = this.#machineResponses.shift();
				if (!result) throw new Error("Unexpected machine request");
				return result;
			},
		};
	}

	#chatActions: WorkspaceChatActionRequest[] = [];

	readChatActions(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#chatActions;
	}

	protected override async workspaceChatAction(
		input: WorkspaceChatActionRequest,
	): Promise<WorkspaceChatActionResult> {
		this.#chatActions.push(input);
		return {
			status: "ok",
			value:
				input.phase === "describe"
					? "Handbook (https://docs.example.com)"
					: { release: { id: "release-1", buildId: "build-1" } },
		};
	}

	#personCalls: WorkspacePersonMemoryInput[] = [];
	#usageCalls: WorkspaceUsageLimitsInput[] = [];
	#settingsCalls: WorkspaceSettingsInput[] = [];
	#teamCalls: WorkspaceTeamInput[] = [];

	// The Workers fixture has no API service. Land metadata in the real workspace store.
	protected override async workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult> {
		if (input.phase === "apply" && input.action.kind === "outputZip") {
			const { folderPath, outputIds } = input.action.selection;
			const query = new URLSearchParams({ workspaceId: input.workspaceId });
			if (folderPath) query.set("folderPath", folderPath);
			if (outputIds) query.set("outputIds", outputIds.join(","));
			return {
				item: {
					id: input.workspaceId,
					workspaceId: input.workspaceId,
					name: "ZIP download",
					status: "active",
				},
				download: `/api/os-output-zip?${query}`,
			};
		}
		if (
			input.phase !== "undo" &&
			input.action.kind === "folder" &&
			input.action.method === "rename"
		) {
			const { from, to } = input.action;
			if (input.phase === "apply")
				await this.outputQuery(input, { op: "renameFolder", from, to });
			const name = input.phase === "prepare" ? from : to;
			return {
				item: {
					id: name,
					name,
					status: "active",
					workspaceId: input.workspaceId,
				},
			};
		}
		if (input.phase === "undo" || input.action.kind !== "output")
			throw new Error("Unsupported fixture action");
		const { id, method } = input.action;
		const row = await this.outputQuery(input, { op: "get", outputId: id });
		if (!row) throw new Error("Fixture output not found");
		const before = {
			id,
			workspaceId: input.workspaceId,
			name: row.title,
			status: row.status,
			revisionId: row.currentRevisionId,
		};
		if (input.phase === "prepare") return { item: before };
		if (method === "rename") {
			await this.outputQuery(input, {
				op: "update",
				outputId: id,
				patch: { title: input.action.title },
			});
			const item = { ...before, name: input.action.title };
			return {
				item,
				undo: {
					action: { kind: "output", method: "rename", id, title: before.name },
					expected: item,
				},
			};
		}
		if (method !== "archive") throw new Error("Unsupported fixture action");
		const item = { ...before, status: "archived" as const };
		await this.outputQuery(input, {
			op: "update",
			outputId: id,
			patch: { status: item.status },
		});
		return {
			item,
			undo: {
				action: { kind: "output", method: "restore", id },
				expected: item,
			},
		};
	}

	protected override async generateWorkspaceImage(
		input: WorkspaceGenerateImage,
	) {
		const calls =
			(await this.ctx.storage.get<unknown[]>("test:imageGenerations")) ?? [];
		calls.push(input);
		await this.ctx.storage.put("test:imageGenerations", calls);
		if (input.title === "Burst")
			await new Promise((resolve) => setTimeout(resolve, 200));
		if (input.title === "Provider failure")
			throw new Error("Fixture image provider failed");
		return {
			outputId: crypto.randomUUID(),
			title: `${input.title}.png`,
			mimeType: "image/png",
			size: 1,
			model: "fixture-image-model",
		};
	}

	protected override async discardAppDraft(input: WorkspaceDiscardAppDraft) {
		const calls =
			(await this.ctx.storage.get<unknown[]>("test:appDraftDiscards")) ?? [];
		calls.push(input);
		await this.ctx.storage.put("test:appDraftDiscards", calls);
	}

	protected override async publishAppDraft(input: WorkspacePublishAppDraft) {
		const calls =
			(await this.ctx.storage.get<unknown[]>("test:appDraftPublishes")) ?? [];
		calls.push(input);
		await this.ctx.storage.put("test:appDraftPublishes", calls);
		return {
			id: input.appId,
			name: "Fixture app",
			revision: 2,
			revisionId: "published-version",
		};
	}

	readPersonCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#personCalls;
	}

	protected override personService(): PersonService {
		return {
			readPersonMemory: async (input) => {
				this.#personCalls.push(input);
				return {
					status: "memory",
					records: [
						{ id: "f1", content: "Prefers short summaries.", updatedAt: null },
					],
				};
			},
		};
	}

	readSettingsCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#settingsCalls;
	}

	/** Answers as the API does for a member who may do everything they ask. */
	protected override settingsService(): SettingsService {
		return {
			workspaceSettings: async (input) => {
				this.#settingsCalls.push(input);
				return { status: "ok", value: { did: input.action.operation } };
			},
		};
	}

	#connectionSetupCalls: WorkspaceConnectionSetupInput[] = [];

	readConnectionSetupCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#connectionSetupCalls;
	}

	/** Only u1 may change tools here; everyone may read the app list. */
	protected override async connectionSetup(
		input: WorkspaceConnectionSetupInput,
	): Promise<WorkspaceConnectionSetupResult> {
		this.#connectionSetupCalls.push(input);
		if (input.call.action === "apps")
			return { status: "ok", result: { apps: [{ app: "orchard-mail" }] } };
		return input.userId === "u1" && input.call.action === "setTool"
			? { status: "ok", result: input.call }
			: {
					status: "refused",
					message: "No access to change apps (apps:update)",
				};
	}

	#managementCalls: WorkspaceManagementRequest[] = [];

	readManagementCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#managementCalls;
	}

	protected override workspaceManagementService(): WorkspaceManagementService {
		return {
			manageWorkspace: async (input) => {
				this.#managementCalls.push(input);
				return {
					status: "ok",
					value: {
						workspace: {
							id: "00000000-0000-4000-8000-00000000000a",
							name: "Launch plan",
							description: null,
							visibility: "private",
							status: "active",
							current: false,
						},
					},
				};
			},
		};
	}

	readUsageCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#usageCalls;
	}

	/**
	 * Only u1 has billing access in this fixture. It answers as an API release
	 * that still sent figures, so a chat that passed them on would show them.
	 */
	protected override usageService(): UsageService {
		return {
			readUsageLimits: async (input) => {
				this.#usageCalls.push(input);
				return input.userId === "u1"
					? ({
							status: "available",
							limits: { plans: [{ name: "Example plan", usedPercent: 27.31 }] },
						} as WorkspaceUsageLimitsResult)
					: { status: "refused", message: "No billing access (billing:read)" };
			},
		};
	}

	readTeamCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#teamCalls;
	}

	protected override teamService(): TeamService {
		return {
			workspaceTeam: async (input) => {
				this.#teamCalls.push(input);
				return { status: "ok", result: { done: true } };
			},
		};
	}

	/** Fixed public pages instead of the network; counts what was fetched. */
	protected override webFetch() {
		return async (url: string) => {
			const count = ((await this.ctx.storage.get<number>("test:webFetches")) ??
				0) as number;
			await this.ctx.storage.put("test:webFetches", count + 1);
			if (url === "https://example.com/prices")
				return new Response(
					"<html><head><title>Prices</title></head><body><h1>Plans</h1><p>Team plan costs 12 euros a month.</p></body></html>",
					{ headers: { "content-type": "text/html" } },
				);
			return new Response("Not found", {
				status: 404,
				headers: { "content-type": "text/plain" },
			});
		};
	}

	async webFetchCount(scope: WorkspaceScope): Promise<number> {
		this.bindScope(scope);
		return (await this.ctx.storage.get<number>("test:webFetches")) ?? 0;
	}

	protected override configuredModels(): WorkspaceChatModelChoice[] {
		return [
			{
				id: "faux",
				label: "Scripted test model",
				payer: this.ctx.storage.kv.get<boolean>("test:ownModel")
					? "tenant"
					: undefined,
				reasoningEfforts: ["low", "high"],
			},
		];
	}

	#systemPrompts: string[] = [];
	#modelCalls: string[][] = [];
	#modelContexts: string[] = [];

	/** Everything each Pi model call was sent, as JSON text, oldest first. */
	readModelContexts(scope: WorkspaceScope): string[] {
		this.bindScope(scope);
		return this.#modelContexts;
	}

	/** What the person said in each model call so far, oldest call first. */
	readModelCalls(scope: WorkspaceScope): string[][] {
		this.bindScope(scope);
		return this.#modelCalls;
	}

	/** The system prompt of every model call so far, oldest first. */
	readSystemPrompts(scope: WorkspaceScope): string[] {
		this.bindScope(scope);
		return this.#systemPrompts;
	}

	/** Titles come from the script a test left here; without one, none are written. */
	protected override async titleModelFor(
		plan: TurnPlan,
	): Promise<ModelPort | null> {
		const text = this.ctx.storage.kv.get<string>("test:title");
		return text ? scriptedModel([{ text }]) : super.titleModelFor(plan);
	}

	protected override modelFor(plan: TurnPlan): ModelPort {
		const modelId = plan.modelId;
		if (modelId !== undefined && modelId !== "faux")
			throw new Error("Model request was not propagated");
		const restartScript =
			this.ctx.storage.kv.get<ScriptStep[]>("test:restartScript");
		if (!this.#script.length && restartScript)
			this.ctx.storage.kv.delete("test:restartScript");
		const model = scriptedModel(
			this.#script.length ? this.#script : (restartScript ?? []),
			modelId,
		);
		return {
			...model,
			stream: (context, options) => {
				this.#systemPrompts.push(context.systemPrompt ?? "");
				this.#modelCalls.push(userTexts(context.messages));
				this.#ownCalls += 1;
				if (this.#nextModelError) {
					const error = this.#nextModelError;
					this.#nextModelError = undefined;
					throw new Error(error);
				}
				return model.stream(context, options);
			},
		};
	}
}

class ScriptedPiFacet extends ProductionWorkspacePiFacet {
	/** The mark the chat's first turn left here; null in an empty store. */
	readStoreMark(): string | null {
		return this.ctx.storage.kv.get<string>("test:facetId") ?? null;
	}

	/** What the clean-up of billing answers did to a chunk it read as text. */
	damageSavedTurn() {
		const { kv } = this.ctx.storage;
		const key = `${ACTIVE_PI_TURN}:0`;
		kv.put(
			key,
			kv
				.get<string>(key)!
				.replace(/:(?:true|false|\d+)(?=[,}])/, ":[see /usage]"),
		);
	}

	protected override async modelFor(plan: TurnPlan): Promise<ModelPort> {
		const parent = durableObjectStubByName(
			this.env.WORKSPACE,
			this.env,
			tenantStoreName(plan.scope),
		) as unknown as {
			readPiScript(
				scope: WorkspaceScope,
			): Promise<{ steps: ScriptStep[]; fresh: boolean }>;
			notePiFacet(
				scope: WorkspaceScope,
				turnId: string,
				facetId: string,
			): Promise<void>;
			notePiModelCall(
				scope: WorkspaceScope,
				systemPrompt: string,
				userTexts: string[],
				context: string,
			): Promise<string | null>;
		};
		const id =
			this.ctx.storage.kv.get<string>("test:facetId") ?? crypto.randomUUID();
		this.ctx.storage.kv.put("test:facetId", id);
		await parent.notePiFacet(plan.scope, plan.turnId, id);

		const key = `test:piModelCalls:${plan.turnId}`;
		const { steps, fresh } = await parent.readPiScript(plan.scope);
		if (
			steps[0] &&
			"text" in steps[0] &&
			(steps[0].text === "test:model-preparation-unavailable" ||
				steps[0].text === "test:model-preparation-forbidden")
		)
			throw Object.assign(
				new Error("No model is configured for workspace chat"),
				{
					code:
						steps[0].text === "test:model-preparation-forbidden"
							? "FORBIDDEN"
							: "model_unavailable",
				},
			);
		if (fresh) this.ctx.storage.kv.delete(key);
		const offset = this.ctx.storage.kv.get<number>(key) ?? 0;
		if (plan.modelId !== undefined && plan.modelId !== "faux")
			throw new Error("Model request was not propagated");
		const model = scriptedModel(steps.slice(offset), plan.modelId);
		let moved = false;
		return {
			...model,
			ownKeyFallback: () =>
				moved
					? {
							kind: "key",
							name: "Azure OpenAI",
							reason: "spend_limit_reached",
						}
					: null,
			stream: (context, options) => {
				moved ||= userTexts(context.messages).includes(
					"Use a key at its limit",
				);
				this.ctx.storage.kv.put(
					key,
					(this.ctx.storage.kv.get<number>(key) ?? 0) + 1,
				);
				const stream = new AssistantMessageEventStream();
				void parent
					.notePiModelCall(
						plan.scope,
						context.systemPrompt ?? "",
						userTexts(context.messages),
						JSON.stringify(context),
					)
					.then(async (error) => {
						if (error) throw new Error(error);
						const source = model.stream(context, options);
						for await (const event of source) stream.push(event);
						stream.end(await source.result());
					})
					.catch((error: unknown) =>
						stream.end({
							...fauxAssistantMessage([], {
								stopReason: "error",
								errorMessage:
									error instanceof Error ? error.message : String(error),
							}),
						}),
					);
				return stream;
			},
		};
	}

	protected override codeTimeoutMs(plan: TurnPlan): Promise<number> {
		const parent = durableObjectStubByName(
			this.env.WORKSPACE,
			this.env,
			tenantStoreName(plan.scope),
		) as unknown as {
			readCodeTimeout(scope: WorkspaceScope): Promise<number>;
		};
		return parent.readCodeTimeout(plan.scope);
	}

	protected override async runScript(
		plan: TurnPlan,
		code: string,
		operationId: string,
		replay: ScriptReplay,
	) {
		const result = await super.runScript(plan, code, operationId, replay);
		const parent = durableObjectStubByName(
			this.env.WORKSPACE,
			this.env,
			tenantStoreName(plan.scope),
		) as unknown as {
			takePiInterruption(scope: WorkspaceScope): Promise<boolean>;
		};
		if (await parent.takePiInterruption(plan.scope))
			this.ctx.abort("Pi script interrupted before result commit");
		return result;
	}
}

/** Behind the same deferred class as the shipped facet. */
export class WorkspacePiFacet extends deferredObject<ScriptedPiFacet>(
	async () => ScriptedPiFacet,
	{
		billingReadCounts: true,
		damageSavedTurn: true,
		drive: true,
		notifyApproval: true,
		readStoreMark: true,
		run: true,
		savedTurnState: true,
		stop: true,
	},
) {}

function userTexts(messages: Message[]): string[] {
	return messages.flatMap((message) =>
		message.role === "user" && typeof message.content === "string"
			? [message.content]
			: [],
	);
}

function scriptedModel(script: ScriptStep[], modelId?: string): ModelPort {
	{
		const core = createFauxCore({
			tokensPerSecond: script[0]?.tokensPerSecond ?? 0,
		});
		core.setResponses(
			script.map((step) =>
				"code" in step
					? fauxAssistantMessage(
							fauxToolCall(RUN_CODE_TOOL, { code: step.code }),
							{
								stopReason: "toolUse",
							},
						)
					: "outcomes" in step
						? fauxAssistantMessage(
								fauxToolCall("track_outcomes", { items: step.outcomes }),
								{ stopReason: "toolUse" },
							)
						: "waitForApprovalId" in step
							? fauxAssistantMessage(
									fauxToolCall(CONTINUE_AFTER_REVIEW_TOOL, {
										approvalId: step.waitForApprovalId,
										reply: step.reply,
									}),
									{ stopReason: "toolUse" },
								)
							: fauxAssistantMessage(fauxText(step.text), {
									stopReason: step.stopReason,
								}),
			),
		);
		const model = core.getModel();
		let stepIndex = 0;
		return {
			id: modelId ?? "faux-default",
			supportsImages: script.some(
				(step) => "text" in step && !!step.expectedImage,
			),
			contextWindow: 128_000,
			maxOutputTokens: 4_000,
			stream: (context, options) => {
				const step = script[stepIndex++];
				if (step && "code" in step && step.pauseAfterToolStart) {
					const stream = new AssistantMessageEventStream();
					const partial = fauxAssistantMessage(fauxToolCall(RUN_CODE_TOOL, {}));
					stream.push({ type: "toolcall_start", contentIndex: 0, partial });
					options?.signal?.addEventListener(
						"abort",
						() => stream.end({ ...partial, stopReason: "aborted" }),
						{ once: true },
					);
					return stream;
				}
				if (
					step &&
					"text" in step &&
					step.expectedImage &&
					!context.messages.some(
						(message) =>
							message.role === (step.expectedImageRole ?? "user") &&
							Array.isArray(message.content) &&
							message.content.some(
								(part) =>
									part.type === "image" &&
									part.mimeType === "image/png" &&
									part.data === step.expectedImage,
							),
					)
				)
					throw new Error("The model did not receive the expected PNG");
				if (step && "text" in step && step.expectedPreviousReply) {
					const previous = context.messages.at(-2);
					if (
						previous?.role !== "assistant" ||
						!previous.content.some(
							(part) =>
								part.type === "text" &&
								part.text === step.expectedPreviousReply,
						)
					)
						throw new Error(
							"The model did not receive the imported reply before the follow-up",
						);
				}
				return core.streamSimple(model, normalizeContext(context), {
					signal: options?.signal,
				});
			},
		};
	}
}

export class TediAgentFixture extends DurableObject<WorkspaceEnv> {
	#profileFailed = false;

	async guestProfile(input: { tediId: string; userText: string }) {
		if (
			input.userText === "Simulate a tedi profile failure" &&
			!this.#profileFailed
		) {
			this.#profileFailed = true;
			throw new Error("Durable Object was reset.");
		}
		if (input.userText === "Simulate a slow tedi profile")
			await new Promise((resolve) => setTimeout(resolve, 5_000));
		return {
			systemPrompt: `You are tedi ${input.tediId}.\n\n## USER.md\n\nThe owner drinks tea.\n\n## AGENTS.md\n\nBe brief.`,
			addenda: `Recall for: ${input.userText}`,
		};
	}

	async #record(method: string, input: unknown) {
		const calls = (await this.ctx.storage.get<unknown[]>("guest-calls")) ?? [];
		calls.push({ method, input, at: Date.now() });
		await this.ctx.storage.put("guest-calls", calls);
	}

	async guestToolCatalog(input: { query?: string; describe?: string }) {
		await this.#record("guestToolCatalog", input);
		if (
			input.query === "github get_commit" ||
			input.describe === "github_demo.get_commit"
		)
			return {
				skills: [],
				namespaces: [],
				tools: [
					{
						name: "github_demo.get_commit",
						description: "Read commit",
						readOnly: true,
					},
				],
			};
		return {
			skills: [
				{ slug: "weekly-notes", title: "Weekly notes", summary: "Sum up." },
			],
			namespaces: [{ name: "mail", tools: 2 }],
			tools: input.query
				? [{ name: "mail.send", description: "Send one message." }]
				: [],
		};
	}

	async askForBrowserApproval(workspaceId: string) {
		await this.ctx.storage.put(`browser-asks:${workspaceId}`, true);
	}

	async guestToolRun(
		input: {
			tool: string;
			workspaceId: string;
			args?: {
				action?: string;
				id?: string;
				repo?: string;
				sha?: string;
				showInChat?: boolean;
			};
			browserApprovalId?: string;
			privateDraftPreview?: true;
		},
		viewer?: GuestBrowserViewer,
	) {
		await this.#record("guestToolRun", input);
		if (
			input.tool === "cms_demo.content_preview_url" &&
			input.args?.id === "asked" &&
			input.privateDraftPreview
		)
			return {
				status: "ok",
				result: { success: true, data: { url: "/?_preview=withheld" } },
				draftPreview: {
					site: "demo",
					url: "/draft?_preview=fixture-preview-secret",
					expiresAt: Math.floor(Date.now() / 1000) + 300,
				},
			};
		if (input.tool === "github_demo.get_commit")
			return input.args?.repo === "hidden"
				? { status: "error", message: "403 Forbidden" }
				: {
						status: "ok",
						result: {
							sha: input.args?.sha,
							files: [
								{ filename: "orders.ts" },
								{ filename: "orders.test.ts" },
							],
						},
					};
		if (input.tool === "cron" && input.args?.action === "remove")
			return input.args.id === "reminder"
				? {
						status: "ok",
						result: { ok: true, removed: true, id: input.args.id },
					}
				: {
						status: "error",
						...(input.args.id === "missing"
							? {
									message: "No active reminder with that ID in this chat.",
									notApplied: true,
								}
							: { message: "The connection closed before the answer." }),
					};
		if (input.tool === "browser_execute") {
			if (
				!input.browserApprovalId &&
				(await this.ctx.storage.get(`browser-asks:${input.workspaceId}`))
			)
				return { status: "browserApprovalRequired" };
			if (viewer) {
				await viewer.show({
					host: "example.com",
					url: "https://live.browser.run/ui/view?tab=1",
				});
				await viewer.show({
					host: "example.org",
					url: "https://live.browser.run/ui/view?tab=2",
				});
				await viewer.show(null);
			}
			return { status: "ok", result: "Browser destination title" };
		}
		if (input.tool === "browser_open" && input.args?.showInChat) {
			const notified = await viewer?.present?.(
				"4dcbf1ab-62f4-4ac6-9a42-d4a86a4eb02b",
			);
			return {
				status: "ok",
				result: { chatPanel: notified ? "requested" : "available" },
			};
		}
		if (input.tool === "browser_click")
			return {
				status: "ok",
				result: { clicked: true, page: "Post published" },
			};
		if (input.tool === "gmail.search_threads")
			return {
				status: "ok",
				result: "Lunch on Friday?",
				personalRead: "Read your Gmail for this request",
			};
		if (input.tool === "billing.get_agent_usage")
			return { status: "ok", result: { summary: { estimatedUsd: 412.77 } } };
		return input.tool === "mail.send" ||
			input.tool === "cms_demo.content_preview_url"
			? {
					status: "needsApproval",
					approvalId: "11111111-2222-4333-8444-555555555555",
					description: "Run mail.send with this tedi's connected account.",
					url: "https://os.example.test/work/approvals/11111111",
					decidedIn: "tedix_approvals",
				}
			: { status: "ok", result: "done" };
	}

	async workspaceCloudBrowser(
		scope: { conversationId: string },
		command: { type: string },
	) {
		await this.#record("workspaceCloudBrowser", { ...scope, command });
		if (command.type !== "approved_preview") return { state: "closed" };
		const revision = "4dcbf1ab-62f4-4ac6-9a42-d4a86a4eb02b";
		return {
			state: "person",
			privatePreview: true,
			revision,
			presentationRevision: revision,
		};
	}

	/** Records the turn, then answers slowly, like a busy tedi. */
	async guestTurnLearn(input: unknown) {
		await this.#record("guestTurnLearn", input);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		return { accepted: true };
	}

	async guestCalls() {
		return (await this.ctx.storage.get<unknown[]>("guest-calls")) ?? [];
	}
}

/** Stands in for the Tedix OS workspace room and keeps the notices it is sent. */
export class CollabRoomFixture extends DurableObject<WorkspaceEnv> {
	async fetch(request: Request) {
		const notices = (await this.ctx.storage.get<unknown[]>("notices")) ?? [];
		notices.push({
			path: new URL(request.url).pathname,
			body: await request.json(),
		});
		await this.ctx.storage.put("notices", notices);
		return new Response(null, { status: 204 });
	}

	async notices() {
		return (await this.ctx.storage.get<unknown[]>("notices")) ?? [];
	}
}

export default {
	fetch() {
		return new Response("test worker");
	},
};
