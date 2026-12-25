import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { openPiSessionStore, PiHarness } from "agents/harness/pi";
import { BACKGROUND_CONTEXT as background } from "@earendil-works/chord/context";
import {
	createRegistry,
	defineSignal,
	defineTool,
	Harness,
	ROOT_CONVERSATION_ID,
	type EntryRecord,
	type TaskId,
} from "@earendil-works/pi-durable";
import type {
	AssistantMessageEvent,
	Context,
	Message,
	Usage,
} from "@earendil-works/pi-ai";
// The package root loses this module's initializer in the bundled Worker.
import { createModels } from "@earendil-works/pi-ai/models";
import { isLocalChatModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { str } from "@earendil-works/pi-schema";
import type { PiApprovalWait } from "./workspace-pi-alarm";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	hydrateWorkspaceImages,
	type WorkspaceImageAttachment,
	type WorkspaceToolResultMessage,
	type WorkspaceUserMessage,
} from "./attachments";
import { callFailureText } from "./call-failure";
import { usesWorkspacePiPilot, type WorkspaceEnv } from "./env";
import { workspaceLog } from "./log";
import type { ModelPort } from "./model";
import { describeBinding } from "./binding-declarations";
import {
	CONTINUE_AFTER_REVIEW_TOOL,
	DESCRIBE_BINDING_TOOL,
	priorConversation,
	RUN_CODE_TOOL,
} from "./prompt";
import { runnerTurnModel } from "./runner-model";
import { SANDBOX_TIMEOUT_MS } from "./sandbox";
import { closeOpenToolCalls, compactionCut } from "./turn-compaction";
import { toTurnUsage, TURN_TOOLS, type TurnResult } from "./turn-loop";
import { turnContext } from "./turn-recovery";
import { summarizeHistory } from "./turn-summary";
import { renderRun, stepDetail } from "./turn-tool-results";
import { loopbackEnv } from "./workspace-binding-loopback";
import { readPiCheckpoint, writePiCheckpoint } from "./workspace-pi-checkpoint";
import {
	reportedUsage,
	workspacePiModel,
	workspacePiModels,
} from "./workspace-pi-model";
import type { TurnPlan } from "./workspace-plan-types";
import { createRunnerSandbox } from "./workspace-sandbox-runner";
import { runTurnCode, type LoopEvent } from "./workspace-turn-loop";
import { admittedTurnModel } from "./workspace-turn-models";

export type WorkspacePiResult =
	| TurnResult
	| { stopReason: "failed"; error: string }
	| { stopReason: "parked" };
type PiTurn = {
	/** After compaction, with the summary and the messages kept beside it. */
	plan: TurnPlan;
	onRunner: boolean;
	/** Only writes a reply: shown and saved once, when it is complete. */
	report: boolean;
	/** Pi's name for this run. A retried report keeps its turn, not its run. */
	operationId: string;
	compaction?: TurnResult["compaction"];
	compactionUsage?: Usage;
};
/** A message sent while the turn worked, and how many of its own preceded it. */
type Added = { id: string; after: number; message: WorkspaceUserMessage };
type Projection = { sequence: number; entry: number };
const pendingProjection = "workspace-pi-projection-pending";
const activeTurn = "workspace-pi-turn";
const projection = "workspace-pi-projection";
const approvalDecision = defineSignal({
	name: "workspace-approval-decision",
	version: 1,
	schema: str(),
});
const APPROVAL_RECHECK_MS = 60_000;
const APPROVAL_ACCESS_RETRY_MS = 1_000;
const addedMessages = "workspace-pi-added";
const modelError = "workspace-pi-error";
const images = (callId: string) => `workspace-pi-images:${callId}`;

/** Give the facet Lifecycle its SQLite and route its alarm operations to the workspace. */
function facetLifecycle(
	ctx: DurableObjectState,
	schedule: (time: number | null) => Promise<void>,
) {
	let deadline: number | null = null;
	const set = async (time: number | null) => {
		await schedule(time);
		deadline = time;
	};
	const storage = new Proxy(ctx.storage, {
		get(target, key) {
			if (key === "getAlarm") return async () => deadline;
			if (key === "setAlarm") return (time: number) => set(time);
			if (key === "deleteAlarm") return () => set(null);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const state = new Proxy(ctx, {
		get(target, key) {
			if (key === "storage") return storage;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return new Lifecycle({
		ctx: state,
	} as unknown as DurableObject<WorkspaceEnv>);
}

export class WorkspacePiFacet extends DurableObject<WorkspaceEnv> {
	readonly #sandbox = createRunnerSandbox(this.env);
	readonly #lifecycle = facetLifecycle(this.ctx, (due) => {
		const { plan } = this.#turn();
		return this.#parent(plan).scheduleWorkspacePiWake(
			plan.scope,
			plan.conversationId,
			due,
		);
	});
	#active?: PiTurn;
	#model?: { turnId: string; port: ModelPort };
	#shownModel?: string;
	#running?: Promise<WorkspacePiResult>;
	#driving?: Promise<void>;
	#waiting?: AbortController;
	#compacting?: AbortController;
	readonly #pi = new PiHarness({
		harness: ({ storage, context, onWake }) =>
			Harness.open(
				storage,
				{
					models: () => {
						const { plan } = this.#turn();
						return workspacePiModels(
							this.#modelForTurn(),
							(request, options, recovering) =>
								this.#stream(request, options, recovering),
							(event) => this.#observe(plan, event),
							({ messages }, message) => {
								this.ctx.storage.kv.delete(modelError);
								return this.#showUsage([...messages, message]);
							},
							(error) => this.ctx.storage.kv.put(modelError, error),
						);
					},
					registry: this.#registry(),
					settings: {
						toolExecution: "sequential",
						compaction: { enabled: false },
					},
					onWake,
					// Pi answers "faulted" without the cause; keep it in the log.
					onReport: ({ error, kind }) =>
						workspaceLog.warn("Workspace Pi reported a problem", {
							event: "workspace.pi_report",
							reason: kind,
							error,
						}),
				},
				context,
			),
	});

	constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
		super(ctx, env);
		this.#lifecycle.use(this.#pi);
	}

	#turn() {
		const turn = (this.#active ??= readPiCheckpoint<PiTurn>(
			this.ctx.storage,
			activeTurn,
		));
		if (!turn) throw new Error("Workspace Pi facet has no admitted turn");
		return turn;
	}

	#parent(plan: TurnPlan) {
		return durableObjectStubByName(
			this.env.WORKSPACE,
			this.env,
			tenantStoreName(plan.scope),
		);
	}

	protected modelFor(plan: TurnPlan): ModelPort | Promise<ModelPort> {
		return admittedTurnModel(this.env, plan);
	}

	protected codeTimeoutMs(_plan: TurnPlan): number | Promise<number> {
		return SANDBOX_TIMEOUT_MS;
	}

	#modelForTurn() {
		if (!this.#model)
			throw new Error("Workspace Pi started without its admitted model");
		return this.#model.port;
	}

	async #prepareModel() {
		const { plan, onRunner } = this.#turn();
		if (this.#model?.turnId !== plan.turnId) {
			const parent = this.#parent(plan);
			this.#model = {
				turnId: plan.turnId,
				port: onRunner
					? runnerTurnModel({
							localModelId: isLocalChatModelId(plan.modelId)
								? plan.modelId
								: undefined,
							port: {
								queue: (turn) =>
									parent.workspacePiRunnerQueue(plan.scope, plan.turnId, turn),
								read: (callId) =>
									parent.workspacePiRunnerRead(plan.scope, plan.turnId, callId),
							},
							onState: (machine, state) => {
								this.ctx.waitUntil(
									parent.workspacePiRunnerState(
										plan.scope,
										plan.turnId,
										machine,
										state,
									),
								);
							},
						})
					: await this.modelFor(plan),
			};
		}
		return this.#model.port;
	}

	async #stream(
		request: Context,
		options: { signal?: AbortSignal; maxTokens: number },
		recovering: boolean,
	) {
		const { plan } = this.#turn();
		await this.#parent(plan).assertWorkspacePiTurn(plan.scope, plan.turnId);
		await this.#project(plan);
		const port = this.#modelForTurn();
		const own = request.messages.filter((message) => message.role !== "system");
		await this.#takeAdded(own);
		const context = turnContext({
			model: port,
			systemPrompt: plan.systemPrompt,
			priorSummary: plan.priorSummary,
			history: closeOpenToolCalls(plan.history),
			turn: this.#withAdded(this.#withImages(plan, own)),
			recovering,
		});
		const messages = await hydrateWorkspaceImages(
			context.messages,
			this.env.SKILL_ARTIFACTS,
			plan.scope,
			port.supportsImages === true,
		);
		await this.#showModel(plan, port.id);
		return port.stream(
			{
				messages,
				systemPrompt: context.systemPrompt,
				...(context.tools ? { tools: TURN_TOOLS } : {}),
			},
			options,
		);
	}

	/** What the person sent meanwhile joins after a round of tool results. */
	async #takeAdded(own: Message[]) {
		const { plan, report } = this.#turn();
		if (
			report ||
			isLocalChatModelId(plan.modelId) ||
			own.at(-1)?.role !== "toolResult"
		)
			return;
		const sent = await this.#parent(plan).workspacePiMessages(
			plan.scope,
			plan.turnId,
		);
		const held = this.ctx.storage.kv.get<Added[]>(addedMessages) ?? [];
		const fresh = sent.filter(({ id }) => !held.some((item) => item.id === id));
		if (fresh.length)
			this.ctx.storage.kv.put(addedMessages, [
				...held,
				...fresh.map(({ id, text, imageAttachments }): Added => ({
					id,
					after: own.length,
					message: {
						role: "user",
						content: text,
						...(imageAttachments?.length ? { imageAttachments } : {}),
						timestamp: Date.now(),
					},
				})),
			]);
	}

	#withAdded(own: Message[]): Message[] {
		const added = this.ctx.storage.kv.get<Added[]>(addedMessages) ?? [];
		return own.flatMap((message, index) => [
			message,
			...added
				.filter(({ after }) => after === index + 1)
				.map((item) => item.message),
		]);
	}

	/** Name the model once, and again when the provider reports another. */
	async #showModel(plan: TurnPlan, model: string) {
		const shown = `${plan.turnId}:${model}`;
		if (this.#shownModel === shown) return;
		this.#shownModel = shown;
		await this.#emit(plan, { type: "model_started", data: { model } });
	}

	async #observe(plan: TurnPlan, event: AssistantMessageEvent) {
		const port = this.#modelForTurn();
		await this.#showModel(plan, port.responseMetadata?.().model ?? port.id);
		if (event.type === "text_delta")
			await this.#emit(plan, {
				type: "text_delta",
				data: { text: event.delta },
			});
		else if (event.type === "toolcall_start") {
			// Writing the code can take minutes; the chat shows the step from
			// its first token instead of when the code is complete.
			const call = event.partial.content[event.contentIndex];
			if (call?.type === "toolCall" && call.name === RUN_CODE_TOOL && call.id)
				await this.#emit(plan, {
					type: "tool_call_started",
					data: { toolCallId: call.id },
				});
		}
	}

	/** What the turn used so far; null before any provider receipt. */
	#usage(messages: readonly Message[]): TurnResult["usage"] {
		const { compactionUsage } = this.#turn();
		const receipts = [
			...(compactionUsage ? [compactionUsage] : []),
			...messages.flatMap((message) =>
				message.role === "assistant" ? [message.usage] : [],
			),
		];
		if (!receipts.some(({ totalTokens }) => totalTokens > 0)) return null;
		return receipts.reduce<NonNullable<TurnResult["usage"]>>(
			(total, usage) => ({
				input: total.input + usage.input,
				output: total.output + usage.output,
				cacheRead: total.cacheRead + usage.cacheRead,
				cacheWrite: total.cacheWrite + usage.cacheWrite,
				partial: total.partial || usage.totalTokens === 0,
			}),
			{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, partial: false },
		);
	}

	async #showUsage(messages: readonly Message[]) {
		const usage = this.#usage(messages);
		if (usage)
			await this.#emit(this.#turn().plan, {
				type: "usage_updated",
				data: { usage: toTurnUsage(usage) },
			});
	}

	/**
	 * Replace the older part of a history that no longer fits by a summary,
	 * before the turn starts. Saved with the turn's first message.
	 */
	async #compact(signal: AbortSignal) {
		const turn = this.#turn();
		const { plan } = turn;
		if (turn.compactionUsage) return;
		const model = this.#modelForTurn();
		const cut = compactionCut({
			history: plan.history,
			userMessage: {
				role: "user",
				content: plan.userText,
				timestamp: Date.now(),
			},
			systemPrompt: plan.systemPrompt + priorConversation(plan.priorSummary),
			baseSystemPrompt: plan.systemPrompt,
			model,
		});
		if (cut === 0) return;
		await this.#parent(plan).assertWorkspacePiTurn(plan.scope, plan.turnId);
		await this.#emit(plan, {
			type: "compacting",
			data: { messages: plan.history.length },
		});
		const { summary, usage } = await summarizeHistory(
			model,
			closeOpenToolCalls(plan.history.slice(0, cut)),
			plan.priorSummary,
			signal,
		);
		const text = summary.trim();
		const history = plan.history.slice(cut);
		this.#active = {
			...turn,
			...(usage ? { compactionUsage: reportedUsage(model, usage) } : {}),
			...(text
				? {
						plan: { ...plan, history, priorSummary: text },
						compaction: {
							summary: text,
							droppedMessages: cut,
							retainedMessages: history.length,
						},
					}
				: {}),
		};
		writePiCheckpoint(this.ctx.storage, activeTurn, this.#active);
		await this.#showUsage([]);
		if (text)
			await this.#emit(plan, { type: "compacted", data: { summary: text } });
	}

	#withImages(plan: TurnPlan, messages: Message[]): Message[] {
		return messages.map((message, index) => {
			if (
				message.role === "user" &&
				index === 0 &&
				plan.imageAttachments?.length
			)
				return {
					...message,
					imageAttachments: plan.imageAttachments,
				} satisfies WorkspaceUserMessage;
			if (message.role === "toolResult") {
				const attachments = this.ctx.storage.kv.get<WorkspaceImageAttachment[]>(
					images(message.toolCallId),
				);
				if (attachments?.length)
					return {
						...message,
						imageAttachments: attachments,
					} satisfies WorkspaceToolResultMessage;
			}
			return message;
		});
	}

	async #emit(plan: TurnPlan, event: LoopEvent) {
		if (this.#turn().report && event.type === "text_delta") return;
		return this.#parent(plan).appendTurnEvent(plan.scope, plan.turnId, event);
	}

	async #project(plan: TurnPlan, committed?: readonly EntryRecord[]) {
		const saved = this.ctx.storage.kv.get<Projection>(projection) ?? {
			sequence: 0,
			entry: 0,
		};
		const entries = (committed ?? (await this.#pi.messages())).map((entry) => ({
			id: entry.id,
			messages: (entry.model ?? []).filter(
				(message) => message.role !== "system",
			),
		}));
		const messages = this.#withImages(
			plan,
			entries.flatMap((entry) => entry.messages),
		);
		// A report is saved whole by the workspace, so a retry leaves no draft.
		const { report, compaction } = this.#turn();
		if (report) return messages;
		let receipt = saved;
		const pending = this.ctx.storage.kv.get<Projection>(pendingProjection);
		const latest = entries.at(-1)?.id ?? saved.entry;
		for (const through of new Set([pending?.entry, latest])) {
			if (through === undefined || through <= receipt.entry) continue;
			const start = entries
				.filter((entry) => entry.id <= receipt.entry)
				.reduce((count, entry) => count + entry.messages.length, 0);
			const end = entries
				.filter((entry) => entry.id <= through)
				.reduce((count, entry) => count + entry.messages.length, 0);
			if (start === end) continue;
			const next = { sequence: receipt.sequence + 1, entry: through };
			this.ctx.storage.kv.put(pendingProjection, next);
			await this.#parent(plan).saveTurnProgress(
				plan.scope,
				plan.turnId,
				{
					messages: messages.slice(start, end),
					...(next.sequence === 1 && compaction ? { compaction } : {}),
				},
				next.sequence,
			);
			this.ctx.storage.transactionSync(() => {
				this.ctx.storage.kv.put(projection, next);
				this.ctx.storage.kv.delete(pendingProjection);
			});
			receipt = next;
		}
		return messages;
	}

	#registry() {
		const registry = createRegistry();
		const [script, describe, wait] = TURN_TOOLS;
		registry.install({
			name: "workspace",
			tools: [
				defineTool({
					...script!,
					// The separate runner may replay the script. Its stable operation
					// key goes through the workspace binding journal for every call.
					replay: "safe",
					execute: async ({ code }, api) => {
						const { plan } = this.#turn();
						await this.#project(plan);
						return this.#code(
							plan,
							String(code),
							api.callId,
							String(api.taskId),
						);
					},
				}),
				defineTool({
					...describe!,
					replay: "safe",
					execute: async ({ name }) => {
						const declaration = describeBinding(String(name));
						return {
							output: [
								{
									type: "text",
									text:
										declaration ?? `No binding named ${JSON.stringify(name)}.`,
								},
							],
							isError: declaration === null,
						};
					},
				}),
				defineTool({
					...wait!,
					replay: "safe",
					execute: async ({ approvalId, reply }, api) => {
						const { plan } = this.#turn();
						const latest = (await this.#project(plan)).findLast(
							(message) => message.role === "assistant",
						);
						if (
							latest?.content.filter((block) => block.type === "toolCall")
								.length !== 1 ||
							typeof approvalId !== "string" ||
							!approvalId.trim() ||
							typeof reply !== "string" ||
							!reply.trim()
						)
							return {
								output: [
									{
										type: "text",
										text: "Call this tool alone with an approvalId and a reply.",
									},
								],
								isError: true,
							};
						const until = Date.now() + APPROVAL_RECHECK_MS;
						const signalKey = `${approvalId}:${until}`;
						const state = await this.#parent(plan).workspacePiApprovalProgress(
							plan.scope,
							plan.turnId,
							{
								approvalId,
								taskId: api.taskId,
								signalKey,
							},
							reply,
						);
						if (state.pending) {
							// Stop the RPC waiter. Pi commits the tool's park and owns
							// its wake, so the workspace can become idle during review.
							this.#waiting?.abort();
							return {
								kind: "sleep",
								signals: [approvalDecision.key(signalKey)],
								until:
									"retryAccess" in state
										? Date.now() + APPROVAL_ACCESS_RETRY_MS
										: until,
							};
						}
						if (state.yields)
							return {
								output: [{ type: "text", text: "End this turn here." }],
								control: { terminate: true },
							};
						return {
							output: [
								{
									type: "text",
									text: state.text ?? state.error ?? "Approval unavailable.",
								},
							],
							isError: Boolean(state.error),
						};
					},
				}),
			],
		});
		return registry;
	}

	protected async runScript(plan: TurnPlan, code: string, operationId: string) {
		const parent = this.#parent(plan);
		await parent.assertWorkspacePiTurn(plan.scope, plan.turnId);
		return runTurnCode(
			this.#sandbox,
			{
				env: (runId, key) =>
					loopbackEnv(this.ctx.exports.WorkspaceBindingLoopback, {
						objectName: tenantStoreName(plan.scope),
						scope: plan.scope,
						turnId: plan.turnId,
						runId,
						operationId: key,
					}),
				start: (runId, supportsImages) =>
					parent.startCodeRun(plan.scope, plan.turnId, runId, supportsImages),
				end: (runId, operationId) =>
					parent.endCodeRun(plan.scope, plan.turnId, runId, operationId),
				timeoutMs: await this.codeTimeoutMs(plan),
			},
			this.#modelForTurn().supportsImages === true,
			code,
			operationId,
		);
	}

	async #code(
		plan: TurnPlan,
		code: string,
		callId: string,
		operationId: string,
	) {
		await this.#emit(plan, {
			type: "code_started",
			data: { toolCallId: callId, code: stepDetail(code) },
		});
		const started = Date.now();
		const run = await this.runScript(plan, code, operationId).catch(
			(error: unknown) => ({
				ok: false,
				logs: [],
				error: callFailureText(error),
				durationMs: Date.now() - started,
				unknownCalls: undefined,
				imageAttachments: undefined,
			}),
		);
		if (run.imageAttachments?.length)
			this.ctx.storage.kv.put(images(callId), run.imageAttachments);
		const rendered = renderRun(run);
		const unknown = Boolean(run.unknownCalls?.length);
		await this.#emit(plan, {
			type: run.error?.startsWith("Approval required")
				? "approval_required"
				: "code_finished",
			data: {
				toolCallId: callId,
				ok: run.ok,
				...(unknown ? { unknown: true } : {}),
				error: run.error,
				durationMs: Date.now() - started,
				result: stepDetail(rendered),
			},
		});
		return {
			output: [{ type: "text" as const, text: rendered }],
			isError: !run.ok && !unknown,
		};
	}

	async drive() {
		if (!usesWorkspacePiPilot(this.env, this.#turn().plan.scope)) return;
		// The workspace pre-arms a retry before dispatch. Clear or replace it
		// after Lifecycle has recomputed this facet's next wake.
		await (this.#driving ??= this.#prepareModel()
			.then(() => this.#lifecycle.alarm())
			.finally(() => {
				this.#driving = undefined;
			}));
	}

	/** Recover an interrupted projection during rollback without waking tools or inference. */
	async recoverProjection(turnId: string) {
		const stored = readPiCheckpoint<PiTurn>(this.ctx.storage, activeTurn);
		if (!stored || stored.plan.turnId !== turnId) return;
		const storage = await openPiSessionStore(this.ctx.storage);
		const pi = await Harness.open(
			storage,
			{
				models: createModels(),
				registry: createRegistry(),
				readOnly: true,
			},
			background,
		);
		try {
			const root = await pi.conversation(ROOT_CONVERSATION_ID, background);
			const submission =
				root &&
				(await storage.submissionByRequest(
					root.id,
					stored.operationId,
					background,
				));
			if (root && submission)
				await this.#project(
					stored.plan,
					(await root.context(background)).entries,
				);
		} finally {
			await pi.close(background);
		}
	}

	async notifyApproval(turnId: string, wait: PiApprovalWait) {
		const { plan } = this.#turn();
		if (plan.turnId !== turnId || !usesWorkspacePiPilot(this.env, plan.scope))
			return;
		await this.#prepareModel();
		await this.#pi.signal(
			wait.taskId as TaskId,
			approvalDecision,
			wait.signalKey,
			wait.approvalId,
		);
	}

	async stop(turnId: string) {
		const turn = readPiCheckpoint<PiTurn>(this.ctx.storage, activeTurn);
		if (turn?.plan.turnId !== turnId) return;
		this.#compacting?.abort();
		await this.#prepareModel();
		await this.#pi.abort({ operationId: turn.operationId });
	}

	/**
	 * Run a turn, or go on with it after a restart. `restart` begins the same
	 * turn again: a report whose first run failed before it wrote anything.
	 */
	async run(
		plan: TurnPlan,
		options: { onRunner: boolean; report: boolean; restart: boolean },
	) {
		if (!usesWorkspacePiPilot(this.env, plan.scope))
			throw new Error("Workspace Pi pilot is disabled");
		if (this.#running && this.#turn().plan.turnId !== plan.turnId)
			throw new Error(
				"Workspace Pi facet is still settling the preceding turn",
			);
		return (this.#running ??= this.#run(plan, options).finally(() => {
			this.#running = undefined;
			this.#waiting = undefined;
			this.#compacting = undefined;
		}));
	}

	async #run(
		plan: TurnPlan,
		{
			onRunner,
			report,
			restart,
		}: { onRunner: boolean; report: boolean; restart: boolean },
	): Promise<WorkspacePiResult> {
		const prior = readPiCheckpoint<PiTurn>(this.ctx.storage, activeTurn);
		if (prior && prior.plan.turnId !== plan.turnId)
			await this.stop(prior.plan.turnId);
		if (prior?.plan.turnId === plan.turnId && !restart) this.#active = prior;
		else {
			const turn: PiTurn = {
				plan,
				onRunner,
				report,
				operationId: crypto.randomUUID(),
			};
			this.ctx.storage.transactionSync(() => {
				writePiCheckpoint(this.ctx.storage, activeTurn, turn);
				for (const key of [
					projection,
					pendingProjection,
					addedMessages,
					modelError,
				])
					this.ctx.storage.kv.delete(key);
				for (const [key] of this.ctx.storage.kv.list({
					prefix: "workspace-pi-images:",
				}))
					this.ctx.storage.kv.delete(key);
			});
			this.#active = turn;
		}
		const { operationId } = this.#active;
		const waiter = (this.#waiting = new AbortController());
		await this.#prepareModel();
		const session = await this.#pi.root({
			agent: {
				model: {
					provider: workspacePiModel.provider,
					modelId: workspacePiModel.id,
				},
				maxTurns: 24,
			},
		});
		const conversation = await this.#pi.conversation(session.session.id);
		const retained = await (
			await this.#pi.storage()
		).submissionByRequest(conversation.id, operationId, background);
		if (!retained) {
			this.#compacting = new AbortController();
			await this.#compact(this.#compacting.signal);
			if (this.#compacting.signal.aborted)
				return { stopReason: "failed", error: "cancelled by user" };
			// The workspace's attributed history is read at the provider boundary,
			// so Pi's own context starts empty for every turn.
			await conversation.reset(undefined, background);
			await this.#pi.submit(this.#active.plan.userText, {
				operationId,
				whenBusy: "reject",
			});
		}
		const result = await this.#pi
			.wait(operationId, { signal: waiter.signal })
			.catch((error: unknown) => {
				if (!waiter.signal.aborted) throw error;
				return undefined;
			});
		if (!result) return { stopReason: "parked" };
		const messages = await this.#project(this.#active.plan);
		if (
			result.status !== "done" &&
			result.reason !== "aborted" &&
			result.reason !== "turn_limit"
		)
			return {
				stopReason: "failed",
				error:
					this.ctx.storage.kv.get<string>(modelError) ??
					result.reason ??
					"Workspace Pi did not answer",
			};
		const replies = messages.filter((message) => message.role === "assistant");
		return {
			text: result.text ?? "",
			model: replies.at(-1)?.model ?? this.#modelForTurn().id,
			appended: report ? messages : [],
			steps: replies.length,
			usage: this.#usage(messages),
			stopReason:
				result.reason === "aborted"
					? "aborted"
					: result.reason === "turn_limit"
						? "step_ceiling"
						: "answered",
			approvalsRequested: 0,
			addedMessages: 0,
		};
	}
}
