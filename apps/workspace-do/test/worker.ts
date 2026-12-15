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
/**
 * Test worker: the real WorkspaceDO with a scripted model instead of the AI
 * Gateway, plus a stand-in for the tedi object a guest turn asks for.
 */
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { GuestBrowserViewer } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { WorkspaceUsage } from "../src/workspace-activity";
import { DurableObject } from "cloudflare:workers";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { Message } from "@earendil-works/pi-ai";
import { WorkspaceDO as ProductionWorkspaceDO } from "../src/do";
import { TurnFacet as ProductionTurnFacet } from "../src/workspace-turn-facet";
import type { TurnPlan } from "../src/workspace-plan";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import type { WorkspaceEnv, WorkspaceScope } from "../src/env";
import {
	type BackgroundModelRoute,
	backgroundWorkspaceModel,
	type ModelPort,
} from "../src/model";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { CONTINUE_AFTER_REVIEW_TOOL, RUN_CODE_TOOL } from "../src/prompt";
import type { AccountService } from "../src/accounts";
import type { MachineService } from "../src/machine";
import type { PersonService } from "../src/person";
import type {
	WorkspaceChatDriveInput,
	WorkspaceChatDriveResult,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import type { WorkspacePersonMemoryInput } from "@tedix/api-contract/schemas/workspace-person-memory";
import type {
	WorkspaceMachineInput,
	WorkspaceMachineResult,
} from "@tedix/api-contract/schemas/workspace-machine";
import type {
	WorkspaceConnectionDecisionInput,
	WorkspaceConnectionReadInput,
	WorkspaceConnectionReadResult,
} from "@tedix/api-contract/schemas/workspace-connection-read";

export { WorkspaceBindingLoopback } from "../src/workspace-binding-loopback";
export { OrganizationLogStore } from "../src/organization-log";
export { OrganizationInteractionStore } from "../src/organization-interaction-store";

export type ScriptStep =
	| { code: string; tokensPerSecond?: number; pauseAfterToolStart?: boolean }
	| { waitForApprovalId: string; reply: string; tokensPerSecond?: number }
	| {
			text: string;
			tokensPerSecond?: number;
			expectedImage?: string;
			expectedImageRole?: "user" | "toolResult";
	  };

export function workSubscriptionKey(
	conversationId: string,
	workItemId: string,
) {
	return `test:workSubscription:${conversationId}:${workItemId}`;
}

export class WorkspaceDO extends ProductionWorkspaceDO {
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
	#nextModelError: string | undefined;
	#projectionFailures = 0;
	#loseTransferReply = false;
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

	/** Hold every file publish for `ms`, like a slow shared database. */
	async delayProjections(scope: WorkspaceScope, ms: number) {
		this.bindScope(scope);
		await this.ctx.storage.put("test:projectionDelayMs", ms);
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
		const delay = await this.ctx.storage.get<number>("test:projectionDelayMs");
		if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
		return super.projectOutput(scope, outputId);
	}

	/** Script the next turn's model responses, in order. */
	scriptModel(scope: WorkspaceScope, steps: ScriptStep[]) {
		this.bindScope(scope);
		this.#script = steps;
	}

	#background: {
		catalog: ModelCatalogConfig;
		policy?: OrganizationRunnerPolicy;
		title: string;
	} | null = null;
	#backgroundCalls: Array<{ modelId: string; turnModelId?: string }> = [];

	/**
	 * Choose background models from this catalog and runner policy, and answer
	 * every background call with `title`. Without it, no background model runs.
	 */
	scriptBackgroundModel(
		scope: WorkspaceScope,
		choice: {
			catalog: ModelCatalogConfig;
			policy?: OrganizationRunnerPolicy;
			title: string;
		},
	) {
		this.bindScope(scope);
		this.#background = choice;
	}

	/** The background model calls so far, with the model of the turn they followed. */
	readBackgroundCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#backgroundCalls;
	}

	protected override async backgroundModelRoute(): Promise<BackgroundModelRoute | null> {
		if (!this.#background) return null;
		// A deployment with Tedix's AI Gateway, which own-key models run through.
		return backgroundWorkspaceModel(
			{
				...this.env,
				AI_GATEWAY_ACCOUNT_ID: "fictional-account",
				AI_GATEWAY_LLM_ID: "fictional-gateway",
				CF_AI_GATEWAY_TOKEN: "fictional-token",
			},
			this.#background.catalog,
			this.#background.policy,
		);
	}

	protected override backgroundModel(
		plan: TurnPlan,
		route: BackgroundModelRoute,
	): ModelPort {
		const model = scriptedModel(
			[{ text: this.#background?.title ?? "" }],
			route.modelId,
		);
		return {
			...model,
			stream: (context, options) => {
				this.#backgroundCalls.push({
					modelId: route.modelId,
					turnModelId: plan.modelId,
				});
				return model.stream(context, options);
			},
		};
	}

	failNextModelCall(scope: WorkspaceScope, message: string) {
		this.bindScope(scope);
		this.#nextModelError = message;
	}

	readScript(scope: WorkspaceScope): ScriptStep[] {
		this.bindScope(scope);
		return this.#script;
	}

	#codeTimeoutMs: number | null = null;

	/** Wait this long for a code run instead of the usual limit. */
	limitCodeRuns(scope: WorkspaceScope, ms: number) {
		this.bindScope(scope);
		this.#codeTimeoutMs = ms;
	}

	readCodeTimeout(scope: WorkspaceScope): number {
		this.bindScope(scope);
		return this.codeTimeoutMs();
	}

	protected override codeTimeoutMs(): number {
		return this.#codeTimeoutMs ?? super.codeTimeoutMs();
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

	#driveResponses: WorkspaceChatDriveResult[] = [];
	#driveCalls: WorkspaceChatDriveInput[] = [];

	scriptDriveReads(
		scope: WorkspaceScope,
		responses: WorkspaceChatDriveResult[],
	) {
		this.bindScope(scope);
		this.#driveResponses = responses;
	}

	readDriveCalls(scope: WorkspaceScope) {
		this.bindScope(scope);
		return this.#driveCalls;
	}

	protected override accountService(): AccountService {
		return {
			readLinkedDrive: async (input) => {
				this.#driveCalls.push(input);
				const result = this.#driveResponses.shift();
				if (!result) throw new Error("Unexpected Drive read");
				return result;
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

	#personCalls: WorkspacePersonMemoryInput[] = [];

	// The Workers fixture has no API service. Land metadata in the real workspace store.
	protected override async workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult> {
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

	protected override configuredModels() {
		return [{ id: "faux", label: "Scripted test model" }];
	}

	#systemPrompts: string[] = [];
	#modelCalls: string[][] = [];

	/** What the person said in each model call so far, oldest call first. */
	readModelCalls(scope: WorkspaceScope): string[][] {
		this.bindScope(scope);
		return this.#modelCalls;
	}

	noteModelCall(scope: WorkspaceScope, userTexts: string[]) {
		this.bindScope(scope);
		this.#modelCalls.push(userTexts);
	}

	/** The system prompt of every model call so far, oldest first. */
	readSystemPrompts(scope: WorkspaceScope): string[] {
		this.bindScope(scope);
		return this.#systemPrompts;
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

export class TurnFacet extends ProductionTurnFacet {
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

	protected override async modelFor(plan: TurnPlan): Promise<ModelPort> {
		if (plan.modelId !== undefined && plan.modelId !== "faux")
			throw new Error("Facet model request was not propagated");
		const parent = durableObjectStubByName(
			this.env.WORKSPACE,
			this.env,
			tenantStoreName(plan.scope),
		) as unknown as {
			readScript(scope: WorkspaceScope): Promise<ScriptStep[]>;
			noteModelCall(scope: WorkspaceScope, userTexts: string[]): Promise<void>;
		};
		const model = scriptedModel(
			await parent.readScript(plan.scope),
			plan.modelId,
		);
		return {
			...model,
			stream: (context, options) => {
				void parent.noteModelCall(plan.scope, userTexts(context.messages));
				return model.stream(context, options);
			},
		};
	}
}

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
					: "waitForApprovalId" in step
						? fauxAssistantMessage(
								fauxToolCall(CONTINUE_AFTER_REVIEW_TOOL, {
									approvalId: step.waitForApprovalId,
									reply: step.reply,
								}),
								{ stopReason: "toolUse" },
							)
						: fauxAssistantMessage(fauxText(step.text)),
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
				return core.streamSimple(model, normalizeContext(context), {
					signal: options?.signal,
				});
			},
		};
	}
}

export class TediAgentFixture extends DurableObject<WorkspaceEnv> {
	async guestProfile(input: { tediId: string; userText: string }) {
		if (input.userText === "Simulate a tedi profile failure")
			throw new Error("Durable Object was reset.");
		return {
			systemPrompt: `You are tedi ${input.tediId}.`,
			addenda: `Recall for: ${input.userText}`,
		};
	}

	async #record(method: string, input: unknown) {
		const calls = (await this.ctx.storage.get<unknown[]>("guest-calls")) ?? [];
		calls.push({ method, input, at: Date.now() });
		await this.ctx.storage.put("guest-calls", calls);
	}

	async guestToolCatalog(input: { query?: string }) {
		await this.#record("guestToolCatalog", input);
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
			args?: { action?: string; id?: string };
			browserApprovalId?: string;
		},
		viewer?: GuestBrowserViewer,
	) {
		await this.#record("guestToolRun", input);
		if (input.tool === "cron" && input.args?.action === "remove")
			return input.args.id === "reminder"
				? {
						status: "ok",
						result: { ok: true, removed: true, id: input.args.id },
					}
				: {
						status: "error",
						message: "No active reminder with that ID in this chat.",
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
		return input.tool === "mail.send"
			? {
					status: "needsApproval",
					approvalId: "11111111-2222-4333-8444-555555555555",
					description: "Run mail.send with this tedi's connected account.",
					url: "https://os.example.test/work/approvals/11111111",
					decidedIn: "tedix_approvals",
				}
			: { status: "ok", result: "done" };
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
