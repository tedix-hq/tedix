import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { PiHarness } from "agents/harness/pi";
import { BACKGROUND_CONTEXT as background } from "@earendil-works/chord/context";
import type { BillingReadPosition } from "@tedix/api-contract/utils/billing-read-counts";
import {
	createRegistry,
	defineSignal,
	defineTool,
	Harness,
	type TaskId,
} from "@earendil-works/pi-durable";
import type {
	AssistantMessageEvent,
	Context,
	Message,
	Usage,
} from "@earendil-works/pi-ai";
import { isLocalChatModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { str } from "@earendil-works/pi-schema";
import { countChatBillingReads } from "./workspace-billing-reads";
import type { PiApprovalWait } from "./workspace-pi-alarm";
import { createFacetWake } from "./workspace-pi-wake";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import {
	durableObjectIdFromName,
	durableObjectStubByName,
} from "@tedix/worker-kit/durable-objects";
import {
	hydrateWorkspaceImages,
	type WorkspaceImageAttachment,
	type WorkspaceToolResultMessage,
	type WorkspaceUserMessage,
} from "./attachments";
import { callFailureText } from "./call-failure";
import type { WorkspaceEnv } from "./env";
import { workspaceLog } from "./log";
import type { ModelPort } from "./model";
import { describeBinding } from "./binding-declarations";
import {
	describeForSmallModel,
	moduleForSmallModel,
	withTurnNotes,
} from "./prompt-small-model";
import {
	CONTINUE_AFTER_REVIEW_TOOL,
	DESCRIBE_BINDING_TOOL,
	priorConversation,
	workspaceBindingGuidance,
	RUN_CODE_TOOL,
} from "./prompt";
import { runnerTurnModel } from "./runner-model";
import { newScriptReplay, SANDBOX_TIMEOUT_MS } from "./sandbox";
import type { ScriptReplay } from "./runtime";
import { INTERRUPTION_CHECK_SCRIPT } from "./test-chat-interruption";
import { closeOpenToolCalls, compactionCut } from "./turn-compaction";
import {
	type AddedMessage,
	SMALL_MODEL_TOOLS,
	STEP_LIMIT_NOTICE,
	toTurnUsage,
	TURN_TOOLS,
	type TurnProgress,
	type TurnResult,
} from "./turn-result";
import {
	hasFreshProgress,
	keepVerified,
	turnContext,
	updateOutcomes,
	type Outcome,
} from "./turn-recovery";
import { summarizeHistory, summarizeStoppedTurn } from "./turn-summary";
import { renderRun, stepDetail } from "./turn-tool-results";
import { loopbackEnv } from "./workspace-binding-loopback";
import {
	ACTIVE_PI_TURN as activeTurn,
	deletePiCheckpoint,
	piCheckpointState,
	readPiCheckpoint,
	UnreadablePiCheckpointError,
	writePiCheckpoint,
} from "./workspace-pi-checkpoint";
import {
	reportedUsage,
	workspacePiModel,
	workspacePiModels,
} from "./workspace-pi-model";
import type { TurnPlan } from "./workspace-plan-types";
import { createRunnerSandbox } from "./workspace-sandbox-runner";
import { runTurnCode, type LoopEvent } from "./turn-code-run";
import { admittedTurnModel } from "./workspace-turn-models";

type WorkspacePiResult =
	| TurnResult
	| { stopReason: "failed"; error: string; errorCode?: string }
	| { stopReason: "parked" };
type PiTurn = {
	/** After compaction, with the summary and the messages kept beside it. */
	plan: TurnPlan;
	onRunner: boolean;
	/** Only writes a reply: shown and saved once, when it is complete. */
	report: boolean;
	/** Pi's name for this run. A retried report keeps its turn, not its run. */
	operationId: string;
	continuations?: number;
	progressCheck?: number;
	compaction?: TurnResult["compaction"];
	compactionUsage?: Usage;
	stoppedSummary?: { text: string; usage?: Usage };
};
/** A message sent while the turn worked, and how many of its own preceded it. */
type Added = { id: string; after: number; message: WorkspaceUserMessage };
type Projection = { sequence: number; entry: number };
const checklist = "workspace-pi-checklist";
/** Outlives the turn, unlike the checklist. */
const verifiedOutcomes = "workspace-pi-verified-outcomes";
const heldAction = "workspace-pi-held-action";
const reminder =
	"Tedix progress check. This grants no new permission. Check the open items in track_outcomes against the original request and corrections. Finish remaining authorized work, reuse existing results, respect cancellations and holds, then update the checklist. Never repeat uncertain actions.";
const pendingProjection = "workspace-pi-projection-pending";
/** Set when the saved turn was unreadable: its run in Pi may still be open. */
const lostTurn = "workspace-pi-turn-lost";
const projection = "workspace-pi-projection";
const approvalDecision = defineSignal({
	name: "workspace-approval-decision",
	version: 1,
	schema: str(),
});
const APPROVAL_RECHECK_MS = 60_000;
const APPROVAL_ACCESS_RETRY_MS = 1_000;
const addedMessages = "workspace-pi-added";
/** The model call under way: Pi's run and the replies it had before. */
const openedCall = "workspace-pi-opened-call";
const modelError = "workspace-pi-error";
const modelErrorCode = "workspace-pi-error-code";
/**
 * How long reply text collects before it is shown. A model sends a word at a
 * time, and showing each one costs a call, a row and a push of its own.
 */
const SHOW_TEXT_MS = 50;
/** How long a turn waits for the one before it to end. */
const SETTLE_MS = 3_000;
/** The first use of a chat's Pi session creates it with these. */
const rootSession = {
	agent: {
		model: {
			provider: workspacePiModel.provider,
			modelId: workspacePiModel.id,
		},
		maxTurns: 24,
	},
};
const savedScripts = "workspace-pi-script:";
/** A script's fixed clock and chance, and what its earlier runs left. */
type SavedScript = {
	replay: ScriptReplay;
	files: string[];
	images: WorkspaceImageAttachment[];
	waits?: { approvalIds: string[]; since: number };
};
const images = (callId: string) => `workspace-pi-images:${callId}`;

/** Give the facet Lifecycle its SQLite and route its alarm operations to `wake`. */
function facetLifecycle(
	ctx: DurableObjectState,
	wake: Pick<ReturnType<typeof createFacetWake>, "get" | "set">,
	namedId: () => DurableObjectId,
) {
	const storage = new Proxy(ctx.storage, {
		get(target, key) {
			if (key === "getAlarm") return async () => wake.get();
			if (key === "setAlarm") return (time: number) => wake.set(time);
			if (key === "deleteAlarm") return () => wake.set(null);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const state = new Proxy(ctx, {
		get(target, key) {
			if (key === "storage") return storage;
			if (key === "id" && target.id.name === undefined) return namedId();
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
	readonly #wake = createFacetWake({
		save: (due) => {
			const { plan } = this.#turn();
			return this.#parent(plan).scheduleWorkspacePiWake(
				plan.scope,
				plan.conversationId,
				due,
			);
		},
		run: async () => {
			const { turnId } = this.#turn().plan;
			const started = Date.now();
			workspaceLog.info("Workspace Pi wake entered Lifecycle", {
				event: "workspace.pi_phase",
				stage: "alarm-start",
				traceId: turnId,
				scriptPendingMs:
					this.#scriptStartedAt === undefined
						? undefined
						: started - this.#scriptStartedAt,
			});
			await this.#prepareModel();
			await this.#lifecycle.alarm();
			workspaceLog.info("Workspace Pi wake left Lifecycle", {
				event: "workspace.pi_phase",
				stage: "alarm-end",
				traceId: turnId,
				durationMs: Date.now() - started,
			});
		},
		background: (work) => this.ctx.waitUntil(work),
	});
	// An alarm can reopen the workspace without its name after a local restart.
	// Facets share the parent ID. Restore its name from the admitted turn only
	// if the namespace resolves it back to this same object.
	readonly #lifecycle = facetLifecycle(this.ctx, this.#wake, () => {
		const id = durableObjectIdFromName(
			this.env.WORKSPACE,
			this.env,
			tenantStoreName(this.#turn().plan.scope),
		);
		if (!id.equals(this.ctx.id))
			throw new Error("Chat turn belongs to a different workspace");
		return id;
	});
	#active?: PiTurn;
	#model?: { turnId: string; port: ModelPort };
	#shownModel?: string;
	/** The turn whose move to Tedix credits is already in the chat. */
	#shownFallback?: string;
	#running?: Promise<WorkspacePiResult>;
	#scriptStartedAt?: number;
	/** When each step up to the turn's first words ended; logged once. */
	#steps?: {
		startedAt: number;
		readyAt?: number;
		checkedAt?: number;
		admittedAt?: number;
	};
	/** Reply text that waits for the next call, which takes all of it. */
	#text = "";
	#checkingOutcomes = false;
	#sendingText?: Promise<void>;
	/** Set while something waits for all text; ends the pause between calls. */
	#flushing = false;
	#endPause?: () => void;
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
							async ({ messages }, message) => {
								this.ctx.storage.kv.delete(modelError);
								this.ctx.storage.kv.delete(modelErrorCode);
								await this.#textShown();
								return this.#showUsage([...messages, message]);
							},
							(error, code) => {
								this.ctx.storage.kv.put(modelError, error);
								if (code) this.ctx.storage.kv.put(modelErrorCode, code);
								else this.ctx.storage.kv.delete(modelErrorCode);
							},
							Boolean(plan.smallModel),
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

	/** Counts only; see `workspace-billing-reads.ts`. */
	billingReadCounts(from?: BillingReadPosition) {
		return countChatBillingReads(this.ctx.storage, from);
	}

	/** Counts only; see `workspace-saved-turns.ts`. */
	savedTurnState() {
		return piCheckpointState(this.ctx.storage, activeTurn);
	}

	/**
	 * The turn as it was saved. One that no longer parses cannot go on, so it is
	 * dropped here, and the workspace ends the turn in the chat.
	 */
	#savedTurn(): PiTurn | undefined {
		const { storage } = this.ctx;
		try {
			return readPiCheckpoint<PiTurn>(storage, activeTurn);
		} catch (error) {
			if (!(error instanceof UnreadablePiCheckpointError)) throw error;
			storage.transactionSync(() => {
				deletePiCheckpoint(storage, activeTurn);
				storage.kv.put(lostTurn, true);
			});
			workspaceLog.warn("Dropped a saved chat turn that cannot be read", {
				event: "workspace.pi_turn_unreadable",
				objectId: this.ctx.id.toString(),
			});
			return undefined;
		}
	}

	#turn() {
		const turn = (this.#active ??= this.#savedTurn());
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
		return admittedTurnModel(this.env, this.ctx, plan, () => {
			if (this.#steps) this.#steps.admittedAt ??= Date.now();
		});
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
							modelId: plan.modelId,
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
		const port = this.#modelForTurn();
		// Do not stream a premature completion claim that may be withdrawn.
		this.#checkingOutcomes = !!this.ctx.storage.kv
			.get<Outcome[]>(checklist)
			?.some((item) => item.status === "open");
		const own = request.messages.filter((message) => message.role !== "system");
		await this.#openModelCall(plan, port.id, own);
		if (this.#steps) this.#steps.checkedAt ??= Date.now();
		const turn = this.#withAdded(this.#withImages(plan, own));
		const context = turnContext({
			model: port,
			systemPrompt: plan.systemPrompt,
			priorSummary: plan.priorSummary,
			history: closeOpenToolCalls(plan.history),
			turn: plan.smallModel ? withTurnNotes(turn, plan.smallModel) : turn,
			recovering,
		});
		const messages = port.takesFileReferences
			? context.messages
			: await hydrateWorkspaceImages(
					context.messages,
					this.env.SKILL_ARTIFACTS,
					plan.scope,
					port.supportsImages === true,
				);
		return port.stream(
			{
				messages,
				systemPrompt: context.systemPrompt,
				...(context.tools && !plan.smallModel?.chatOnly
					? {
							tools: plan.smallModel ? SMALL_MODEL_TOOLS : TURN_TOOLS,
						}
					: {}),
			},
			options,
		);
	}

	/**
	 * One call before each model call: the workspace checks the turn, and only
	 * then saves what the turn produced and shows the model.
	 */
	async #openModelCall(plan: TurnPlan, model: string, own: Message[]) {
		// What the person sent meanwhile joins after a round of tool results.
		const takeMessages =
			!this.#turn().report &&
			!isLocalChatModelId(plan.modelId) &&
			own.at(-1)?.role === "toolResult";
		// The same call again was cut off: what it showed is written anew.
		const call = `${this.#turn().operationId}:${own.filter(({ role }) => role === "assistant").length}`;
		const restarted = this.ctx.storage.kv.get<string>(openedCall) === call;
		this.ctx.storage.kv.put(openedCall, call);
		let sent: AddedMessage[] | undefined;
		const open = async (progress?: TurnProgress, sequence?: number) => {
			sent = await this.#parent(plan).beginWorkspacePiModelCall(
				plan.scope,
				plan.turnId,
				{
					progress,
					sequence,
					model: this.#namesModel(plan, model) ? model : undefined,
					takeMessages,
					restarted,
				},
			);
		};
		await this.#project(plan, (progress, sequence) =>
			sent
				? this.#saveProgress(plan, progress, sequence)
				: open(progress, sequence),
		);
		if (!sent) await open();
		this.#addMessages(own, sent ?? []);
	}

	#addMessages(own: Message[], sent: AddedMessage[]) {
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
	#namesModel(plan: TurnPlan, model: string) {
		const shown = `${plan.turnId}:${model}`;
		if (this.#shownModel === shown) return false;
		this.#shownModel = shown;
		return true;
	}

	/** Where the wait for a turn's first words went, from the start of its run. */
	#logSteps(plan: TurnPlan) {
		const steps = this.#steps;
		if (!steps) return;
		this.#steps = undefined;
		const after = (at?: number) => (at ? at - steps.startedAt : null);
		workspaceLog.info("Workspace reply started", {
			event: "workspace.reply_steps",
			traceId: plan.turnId,
			readyMs: after(steps.readyAt),
			checkedMs: after(steps.checkedAt),
			admittedMs: after(steps.admittedAt),
			firstTextMs: Date.now() - steps.startedAt,
		});
	}

	/** Show reply text at once, then what arrived every `SHOW_TEXT_MS`. */
	#showText(plan: TurnPlan, text: string) {
		if (this.#turn().report || this.#checkingOutcomes) return;
		this.#logSteps(plan);
		this.#text += text;
		if (this.#sendingText) return;
		const send = async () => {
			while (this.#text) {
				const data = { text: this.#text };
				this.#text = "";
				await this.#parent(plan).appendTurnEvent(plan.scope, plan.turnId, {
					type: "text_delta",
					data,
				});
				if (!this.#flushing)
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, SHOW_TEXT_MS);
						this.#endPause = () => {
							clearTimeout(timer);
							resolve();
						};
					});
			}
			this.#sendingText = undefined;
		};
		this.#sendingText = send();
		// `#textShown` reports it.
		this.#sendingText.catch(() => {});
	}

	/** All reply text so far is with the workspace, or this throws. */
	async #textShown() {
		this.#flushing = true;
		this.#endPause?.();
		try {
			await this.#sendingText;
		} catch (error) {
			this.#sendingText = undefined;
			this.#text = "";
			throw error;
		} finally {
			this.#flushing = false;
		}
	}

	async #observe(plan: TurnPlan, event: AssistantMessageEvent) {
		const port = this.#modelForTurn();
		const model = port.responseMetadata?.().model ?? port.id;
		if (this.#namesModel(plan, model))
			await this.#emit(plan, { type: "model_started", data: { model } });
		const ownKeyFallback = port.ownKeyFallback?.();
		if (ownKeyFallback && this.#shownFallback !== plan.turnId) {
			this.#shownFallback = plan.turnId;
			await this.#emit(plan, {
				type: "own_key_fallback",
				data: { ...ownKeyFallback },
			});
		}
		if (event.type === "text_delta") this.#showText(plan, event.delta);
		else if (event.type === "done" || event.type === "error")
			await this.#textShown();
		else if (event.type === "toolcall_start") {
			// Writing the code can take minutes; the chat shows the step from
			// its first token instead of when the code is complete.
			const call = event.partial.content[event.contentIndex];
			if (call?.type === "toolCall" && call.name === RUN_CODE_TOOL && call.id) {
				// The chat orders text and steps as they reach it.
				await this.#textShown();
				await this.#emit(plan, {
					type: "tool_call_started",
					data: { toolCallId: call.id },
				});
			}
		}
	}

	/** What the turn used so far; null before any provider receipt. */
	#usage(messages: readonly Message[]): TurnResult["usage"] {
		const { compactionUsage, stoppedSummary } = this.#turn();
		const receipts = [
			...(compactionUsage ? [compactionUsage] : []),
			...(stoppedSummary?.usage ? [stoppedSummary.usage] : []),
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
		await this.#textShown();
		return this.#parent(plan).appendTurnEvent(plan.scope, plan.turnId, event);
	}

	#saveProgress(plan: TurnPlan, progress: TurnProgress, sequence: number) {
		return this.#parent(plan).saveTurnProgress(
			plan.scope,
			plan.turnId,
			progress,
			sequence,
		);
	}

	async #project(
		plan: TurnPlan,
		save = (progress: TurnProgress, sequence: number): Promise<void> =>
			this.#saveProgress(plan, progress, sequence),
	) {
		const saved = this.ctx.storage.kv.get<Projection>(projection) ?? {
			sequence: 0,
			entry: 0,
		};
		const started = Date.now();
		workspaceLog.info("Workspace Pi reading its active transcript", {
			event: "workspace.pi_phase",
			stage: "transcript-start",
			traceId: plan.turnId,
		});
		const transcript = await this.#pi.messages();
		workspaceLog.info("Workspace Pi read its active transcript", {
			event: "workspace.pi_phase",
			stage: "transcript-end",
			traceId: plan.turnId,
			durationMs: Date.now() - started,
			piEntries: transcript.length,
			piMessages: transcript.reduce(
				(count, entry) => count + (entry.model?.length ?? 0),
				0,
			),
		});
		// Only the first user input comes from the person. Corrections enter
		// separately through #withAdded. Keep the internal progress check private.
		let firstInput = true;
		const entries = transcript.map((entry) => ({
			id: entry.id,
			messages: (entry.model ?? []).filter((message) => {
				if (message.role !== "user") return message.role !== "system";
				if (!firstInput) return false;
				firstInput = false;
				return true;
			}),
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
			await save(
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
		const [script, describe, wait, track] = TURN_TOOLS;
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
						return this.#script(
							plan,
							plan.interruptionCheck
								? INTERRUPTION_CHECK_SCRIPT
								: plan.smallModel
									? moduleForSmallModel(String(code))
									: String(code),
							api.callId,
							api.taskId,
						);
					},
				}),
				defineTool({
					...track!,
					replay: "safe",
					execute: async ({ items }) => {
						const { plan } = this.#turn();
						const messages = await this.#project(plan);
						const linked = (plan.outcomeOffsets ?? []).flatMap(
							(offset) => plan.history.at(offset) ?? [],
						);
						const verified =
							this.ctx.storage.kv.get<Outcome[]>(verifiedOutcomes) ?? [];
						const saved = updateOutcomes(
							this.ctx.storage.kv.get<Outcome[]>(checklist) ?? [],
							items as Outcome[],
							[...linked, ...messages],
							verified,
						);
						this.ctx.storage.kv.put(
							verifiedOutcomes,
							keepVerified(verified, saved.items),
						);
						this.ctx.storage.kv.put(checklist, saved.items);
						return {
							output: [{ type: "text", text: JSON.stringify(saved) }],
							isError: !!saved.error,
						};
					},
				}),
				defineTool({
					...describe!,
					replay: "safe",
					execute: async ({ name }) => {
						const { plan } = this.#turn();
						const declaration = plan.smallModel
							? describeForSmallModel(String(name))
							: describeBinding(String(name));
						// The short instructions leave the way to build an app to this.
						const guidance = (plan.smallModel ? name === "apps" : plan.tediId)
							? workspaceBindingGuidance(String(name))
							: "";
						return {
							output: [
								{
									type: "text",
									text: declaration
										? [declaration, guidance].filter(Boolean).join("\n\n")
										: `No binding named ${JSON.stringify(name)}.`,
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

	/**
	 * Run a script to its end. When every call it waits for needs an approval,
	 * Pi parks it and the workspace can sleep. After a decision it runs again
	 * from its start: calls it already made are answered from the record, so
	 * each happens once, and it goes on where it stopped.
	 */
	async #script(plan: TurnPlan, code: string, callId: string, taskId: TaskId) {
		const { kv } = this.ctx.storage;
		const key = savedScripts + String(taskId);
		let script = kv.get<SavedScript>(key);
		if (!script) {
			script = { replay: newScriptReplay(), files: [], images: [] };
			await this.#emit(plan, {
				type: "code_started",
				data: { toolCallId: callId, code: stepDetail(code) },
			});
			kv.put(key, script);
		}
		for (;;) {
			if (script.waits) {
				const signalKey = crypto.randomUUID();
				const state = await this.#parent(plan).workspacePiScriptProgress(
					plan.scope,
					plan.turnId,
					{ taskId, signalKey },
					{ operationId: String(taskId), ...script.waits },
				);
				if (state.pending) {
					// As for a staged change: Pi owns the wake from here.
					this.#waiting?.abort();
					return {
						kind: "sleep" as const,
						signals: [approvalDecision.key(signalKey)],
						until:
							Date.now() +
							("retryAccess" in state
								? APPROVAL_ACCESS_RETRY_MS
								: APPROVAL_RECHECK_MS),
					};
				}
				delete script.waits;
				kv.put(key, script);
			}
			const result = await this.#code(plan, code, callId, taskId, script);
			if (result) return result;
		}
	}

	protected async runScript(
		plan: TurnPlan,
		code: string,
		operationId: string,
		replay: ScriptReplay,
	) {
		const parent = this.#parent(plan);
		await parent.assertWorkspacePiTurn(plan.scope, plan.turnId);
		return runTurnCode(
			this.#sandbox,
			{
				env: (runId, key) =>
					loopbackEnv(
						this.ctx.exports.WorkspaceBindingLoopback,
						{
							objectName: tenantStoreName(plan.scope),
							scope: plan.scope,
							turnId: plan.turnId,
							runId,
							operationId: key,
						},
						this.env,
					),
				start: (runId, supportsImages) =>
					parent.startCodeRun(plan.scope, plan.turnId, runId, supportsImages),
				end: (runId, operationId, paused) =>
					parent.endCodeRun(
						plan.scope,
						plan.turnId,
						runId,
						operationId,
						paused,
					),
				timeoutMs: await this.codeTimeoutMs(plan),
			},
			{
				supportsImages: this.#modelForTurn().supportsImages === true,
				smallModel: Boolean(plan.smallModel),
			},
			code,
			operationId,
			replay,
		);
	}

	/** One run of a script. Nothing comes back when it paused. */
	async #code(
		plan: TurnPlan,
		code: string,
		callId: string,
		taskId: TaskId,
		script: SavedScript,
	) {
		const started = Date.now();
		this.#scriptStartedAt = started;
		const run = await this.runScript(plan, code, String(taskId), script.replay)
			.catch((error: unknown) => ({
				ok: false,
				logs: [] as string[],
				error: callFailureText(error),
				durationMs: Date.now() - started,
				unknownCalls: undefined,
				paused: undefined,
				waitsFor: undefined,
				files: [] as string[],
				imageAttachments: [] as WorkspaceImageAttachment[],
			}))
			.finally(() => {
				this.#scriptStartedAt = undefined;
			});
		workspaceLog.info("Workspace Pi received a sandbox reply", {
			event: "workspace.pi_phase",
			stage: "sandbox-return",
			traceId: plan.turnId,
			durationMs: Date.now() - started,
			scriptLogChars: run.logs.reduce((count, line) => count + line.length, 0),
			imageAttachments: run.imageAttachments.length,
		});
		// A replay answers from the record, so it does not read these again.
		script.files.push(...run.files);
		script.images.push(...run.imageAttachments);
		if (run.paused) {
			if (run.waitsFor?.length) {
				script.waits = { approvalIds: run.waitsFor, since: Date.now() };
				this.ctx.storage.kv.put(savedScripts + String(taskId), script);
				return;
			}
			run.error = "The script stopped before it finished.";
		}
		run.logs.push(...script.files);
		if (script.images.length)
			this.ctx.storage.kv.put(images(callId), script.images);
		const rendered = renderRun(run);
		workspaceLog.info("Workspace Pi rendered a sandbox reply", {
			event: "workspace.pi_phase",
			stage: "sandbox-rendered",
			traceId: plan.turnId,
			scriptResultChars: rendered.length,
		});
		const unknown = Boolean(run.unknownCalls?.length);
		if (unknown || run.error?.startsWith("Approval required"))
			this.ctx.storage.kv.put(heldAction, true);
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

	/** Answers "unreadable" when the turn it should go on with is lost. */
	async drive(): Promise<"unreadable" | undefined> {
		const started = Date.now();
		const coldWake = this.#active === undefined;
		workspaceLog.info("Workspace Pi drive started", {
			event: "workspace.pi_phase",
			stage: "drive-start",
			traceId: this.#active?.plan.turnId,
			coldWake,
			scriptPendingMs:
				this.#scriptStartedAt === undefined
					? undefined
					: started - this.#scriptStartedAt,
		});
		this.#active ??= this.#savedTurn();
		if (!this.#active && this.ctx.storage.kv.get(lostTurn)) return "unreadable";
		if (coldWake)
			workspaceLog.info("Workspace Pi read its saved turn", {
				event: "workspace.pi_phase",
				stage: "checkpoint-end",
				traceId: this.#active?.plan.turnId,
				historyMessages: this.#active?.plan.history.length,
				durationMs: Date.now() - started,
			});
		await this.#wake.fired();
		workspaceLog.info("Workspace Pi drive finished", {
			event: "workspace.pi_phase",
			stage: "drive-end",
			traceId: this.#active?.plan.turnId,
			durationMs: Date.now() - started,
		});
	}

	async notifyApproval(turnId: string, wait: PiApprovalWait) {
		const { plan } = this.#turn();
		if (plan.turnId !== turnId) return;
		await this.#prepareModel();
		await this.#pi.signal(
			wait.taskId as TaskId,
			approvalDecision,
			wait.signalKey,
			wait.approvalId,
		);
	}

	async stop(turnId: string) {
		const turn = this.#active ?? this.#savedTurn();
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
		options: {
			onRunner: boolean;
			report: boolean;
			restart: boolean;
			/** The wake the workspace stored for this run before it began. */
			wakeBy: number;
		},
	) {
		const startedAt = Date.now();
		await this.#wake.covered(options.wakeBy);
		const settling = () =>
			this.#running !== undefined && this.#turn().plan.turnId !== plan.turnId;
		// A stopped turn needs about a second to end; its successor waits for it
		// here instead of for the workspace's next retry.
		if (settling())
			await Promise.race([
				this.#running!.catch(() => {}),
				scheduler.wait(SETTLE_MS),
			]);
		if (settling())
			throw new Error(
				"Workspace Pi facet is still settling the preceding turn",
			);
		if (!this.#running)
			this.#steps = options.restart ? { startedAt } : undefined;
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
		const prior = this.#active ?? this.#savedTurn();
		if (this.ctx.storage.kv.get(lostTurn)) {
			// Beginning the lost turn again would repeat what it already did.
			if (!restart)
				return {
					stopReason: "failed",
					error: new UnreadablePiCheckpointError().message,
				};
			await this.#closeLostRun(plan, onRunner);
		}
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
					checklist,
					heldAction,
					addedMessages,
					modelError,
					modelErrorCode,
				])
					this.ctx.storage.kv.delete(key);
				for (const prefix of ["workspace-pi-images:", savedScripts])
					for (const [key] of this.ctx.storage.kv.list({ prefix }))
						this.ctx.storage.kv.delete(key);
			});
			this.#active = turn;
		}
		return this.#advance();
	}

	/**
	 * Stop what a lost turn left open in Pi. Opening Pi can take that run up
	 * again, so it gets a turn id the workspace refuses: under the new turn's id
	 * an old script would run once more.
	 */
	async #closeLostRun(plan: TurnPlan, onRunner: boolean) {
		this.#active = {
			plan: { ...plan, turnId: `${plan.turnId}:lost` },
			onRunner,
			report: false,
			operationId: crypto.randomUUID(),
		};
		try {
			await this.#prepareModel();
			await this.#pi.root(rootSession);
			await this.#pi.abort();
			this.ctx.storage.kv.delete(lostTurn);
		} finally {
			this.#active = undefined;
		}
	}

	async #advance(): Promise<WorkspacePiResult> {
		const active = this.#turn();
		const { operationId, report, plan, continuations = 0 } = active;
		const waiter = (this.#waiting = new AbortController());
		await this.#prepareModel();
		const session = await this.#pi.root(rootSession);
		const conversation = await this.#pi.conversation(session.session.id);
		if (this.#steps) this.#steps.readyAt ??= Date.now();
		const retained = await (
			await this.#pi.storage()
		).submissionByRequest(conversation.id, operationId, background);
		if (!retained && continuations) {
			await this.#parent(plan).assertWorkspacePiTurn(plan.scope, plan.turnId);
			if (active.progressCheck === continuations)
				await this.#pi.submit(reminder, { operationId, whenBusy: "reject" });
			else await this.#pi.continue({ operationId });
		} else if (!retained) {
			this.#compacting = new AbortController();
			await this.#compact(this.#compacting.signal);
			if (this.#compacting.signal.aborted)
				return { stopReason: "failed", error: "cancelled by user" };
			// The workspace's attributed history is read at the provider boundary,
			// so Pi's own context starts empty for every turn.
			await conversation.reset(undefined, background);
			await this.#pi.submit(active.plan.userText, {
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
		const messages = await this.#project(active.plan);
		if (
			result.status !== "done" &&
			result.reason !== "aborted" &&
			result.reason !== "turn_limit"
		)
			return {
				stopReason: "failed",
				errorCode: this.ctx.storage.kv.get<string>(modelErrorCode),
				error:
					this.ctx.storage.kv.get<string>(modelError) ??
					result.reason ??
					"Workspace Pi did not answer",
			};
		const open = this.ctx.storage.kv
			.get<Outcome[]>(checklist)
			?.filter((item) => item.status === "open");
		const check =
			result.status === "done" &&
			result.reason !== "turn_limit" &&
			result.reason !== "aborted" &&
			open?.length &&
			!active.progressCheck;
		// A premature answer can consume one of the existing continuation windows.
		// Persist the next operation before submission so a restart
		// attaches to the same run. Bound spend even on constantly changing output.
		if (
			(check ||
				(result.reason === "turn_limit" && hasFreshProgress(messages))) &&
			!report &&
			!plan.interruptionCheck &&
			(plan.actorKind === "user" || plan.actorKind === "tedi") &&
			continuations < 2 &&
			!waiter.signal.aborted &&
			!this.ctx.storage.kv.get(heldAction)
		) {
			await this.#parent(plan).assertWorkspacePiTurn(plan.scope, plan.turnId);
			const next = {
				...active,
				operationId: crypto.randomUUID(),
				continuations: continuations + 1,
				...(check ? { progressCheck: continuations + 1 } : {}),
			};
			writePiCheckpoint(this.ctx.storage, activeTurn, next);
			this.#active = next;
			return this.#advance();
		}
		const replies = messages.filter((message) => message.role === "assistant");
		let text = result.text ?? "";
		if (open?.length && result.status === "done")
			text =
				"I couldn’t verify every step. Still open:\n" +
				open.map((item) => "- " + item.task).join("\n") +
				"\n\n" +
				text;
		if (result.reason === "turn_limit") {
			const turn = this.#turn();
			const { plan } = turn;
			const port = this.#modelForTurn();
			if (!turn.stoppedSummary) {
				await this.#parent(plan).assertWorkspacePiTurn(plan.scope, plan.turnId);
				const summary = await summarizeStoppedTurn(
					port,
					messages,
					plan.userText,
					plan.systemPrompt,
				).catch(() => undefined);
				turn.stoppedSummary = summary
					? { text: summary.text, usage: reportedUsage(port, summary.usage) }
					: { text: "" };
				writePiCheckpoint(this.ctx.storage, activeTurn, turn);
			}
			const draft = replies
				.flatMap((reply) =>
					reply.content.flatMap((part) =>
						part.type === "text" ? [part.text] : [],
					),
				)
				.join("\n\n")
				.trim();
			const findings =
				turn.stoppedSummary.text ||
				text.trim() ||
				draft ||
				"I didn’t get far enough to summarize the findings. You can review the steps above.";
			text = `${findings}\n\n${STEP_LIMIT_NOTICE} Send “Continue” to pick up from here, or ask a narrower question.`;
		}
		return {
			text,
			model: replies.at(-1)?.model ?? this.#modelForTurn().id,
			appended: report ? messages : [],
			usage: this.#usage(messages),
			stopReason:
				result.reason === "aborted"
					? "aborted"
					: result.reason === "turn_limit"
						? "step_ceiling"
						: "answered",
		};
	}
}
