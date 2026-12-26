import {
	type BillingReadPosition,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";
import {
	PiApplicationSession,
	entrySessionMessage,
} from "./pi-session-messages";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { logTediPiReport } from "./pi-report-log";
import { createPiTelemetry } from "./pi-telemetry";
import type { ConfiguredConversationTurn } from "./conversation-facet-configuration";
import { workflowImageUri } from "./workflow-image-handoff";
import { type FinalReportStop, finalReportPrompt } from "./facet-turn-stop";
import { InertRuntimeDO, requiresInertReceiver } from "./inert-runtime-do";
import {
	compareConversationOriginals,
	countWithheldRecords,
	type KeptOriginals,
	type FigureScan,
	scanConversationSlice,
	withholdConversationFigures,
	withholdQuotingChatRows,
} from "./withheld-billing-figures";
class AdmittedPiHarness extends PiHarness {
	constructor(
		options: ConstructorParameters<typeof PiHarness>[0],
		private readonly defer: () => boolean,
		private readonly env: Cloudflare.Env,
		private readonly schedule: (promise: Promise<unknown>) => void,
	) {
		super(options);
	}
	override async onStart(context: Parameters<PiHarness["onStart"]>[0]) {
		return withCoreStore(
			this.env,
			async () => {
				if (this.defer()) return;
				await super.onStart(context);
			},
			this.schedule,
		);
	}
	override async onJob(context: Parameters<PiHarness["onJob"]>[0]) {
		return withCoreStore(this.env, () => super.onJob(context), this.schedule);
	}
}
import type { ToolResultMessage } from "@earendil-works/pi-ai";
/**
 * Native Pi/Agents base. No Think cognition, no AI SDK loop.
 * Application subclasses register native extensions and a governed Models bridge.
 * Deliberately does not pretend Think's beforeStep/TurnConfig hooks are Pi hooks.
 */
import { PiFacetAdmission } from "./pi-facet-admission";
import { admissionIdentity, admissionJson } from "./pi-admission-identity";
import { piNativeSession } from "./pi-native-session";
import { type SessionMessage, type SessionMessagePart } from "agents/sessions";
import { PiHarness } from "agents/harness/pi";
import {
	Harness,
	createRegistry,
	type AgentChange,
	type Conversation,
	type ConversationWatch,
	type EntryId,
	type EntryRecord,
	type Extension,
	type HarnessSettings,
	type Registry,
} from "@earendil-works/pi-durable";
import type {
	ChatOptions,
	PiApplicationProjection,
	PiSubmissionInspection,
} from "./pi-types";

export abstract class PiAgent<
	Env extends Cloudflare.Env,
	State,
> extends PiFacetAdmission<Env, State> {
	/** Operator RPC; see `billing-read-counts.ts`. */
	billingReadCounts(from?: BillingReadPosition, withhold = false) {
		const { storage } = this.ctx;
		return countBillingReads(
			storage,
			from,
			withhold
				? (table, keys) => withholdQuotingChatRows(storage, table, keys)
				: undefined,
		);
	}
	protected readonly piRegistry: Registry = createRegistry();
	private projectionReady?: PiApplicationProjection;
	protected abstract projection(): PiApplicationProjection;
	protected abstract piExtension(): Extension | Promise<Extension>;
	protected abstract piConfiguration(): AgentChange | Promise<AgentChange>;
	/** Settings must remain stable for one admitted turn; subclasses own that gate. */
	protected piSettings(): HarnessSettings {
		return {};
	}
	protected piTelemetry() {
		return createPiTelemetry();
	}

	readonly piHarness = new AdmittedPiHarness(
		{
			harness: async ({ storage, context, onWake }) => {
				await this.assertFacetRuntimeDispatch();
				this.projectionReady = this.projection();
				this.piRegistry.install(await this.piExtension());
				return Harness.open(
					storage,
					{
						models: this.projectionReady.models(),
						registry: this.piRegistry,
						settings: () => this.piSettings(),
						onWake,
						onReport: logTediPiReport,
						telemetry: this.piTelemetry(),
					},
					context,
				);
			},
		},
		() => this.deferFacetPiStartup(),
		this.env,
		(promise) => this.ctx.waitUntil(promise),
	);
	readonly session = new PiApplicationSession(this);

	constructor(ctx: DurableObjectState, env: Env) {
		// A non-admitted or sealed object never runs Agent or Pi code.
		if (requiresInertReceiver(ctx.storage, ctx.id.toString()))
			return new InertRuntimeDO(ctx, env) as unknown as PiAgent<Env, State>;
		super(ctx, env);
		withholdConversationFigures(ctx.storage);
		// PiHarness's onStart supplies durable wake/recovery.
		this.lifecycle.use(this.piHarness);
	}

	/** How this conversation's kept originals compare with what readers see. */
	keptBillingOriginals(): KeptOriginals {
		return compareConversationOriginals(this.ctx.storage);
	}

	/** Rows taken out of this conversation because they held billing figures. */
	withheldRecordCount(): number {
		return countWithheldRecords(this.ctx.storage);
	}

	/** One slice; call again until it is done. */
	checkBillingFigures(countOnly: boolean): FigureScan {
		return this.ctx.storage.transactionSync(() =>
			scanConversationSlice(this.ctx.storage, countOnly),
		);
	}

	protected get appProjection(): PiApplicationProjection {
		return (this.projectionReady ??= this.projection());
	}

	async nativePiSession() {
		return piNativeSession.nativePiSession(this);
	}

	async inspectRecovery(sessionKey: string, operationId?: string) {
		return piNativeSession.inspectRecovery(this, sessionKey, operationId);
	}

	async nativeWatch(): Promise<ConversationWatch> {
		return piNativeSession.nativeWatch(this);
	}

	async nativeConversation(): Promise<Conversation> {
		return piNativeSession.nativeConversation(this);
	}

	async forkForRegeneration(operationId: string): Promise<void> {
		return piNativeSession.forkForRegeneration(this, operationId);
	}
	async registerOriginalUiMessage(
		operationId: string,
		message: SessionMessage,
	): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				if (message.role !== "user")
					throw new Error("Original UI display must be a user message");
				const key = `pi-ui-operation:${operationId}`;
				const prior = await this.ctx.storage.get<SessionMessage>(key);
				if (prior && JSON.stringify(prior) !== JSON.stringify(message))
					throw new Error("Original UI message changed for admitted operation");
				if (!prior) await this.ctx.storage.put(key, message);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async retainSubmissionDisplay(operationId: string): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				const storage = this.ctx.storage;
				const key = `pi-ui-operation:${operationId}`;
				if (!storage.kv.get(key)) return;
				const stored = await (
					await this.piHarness.storage()
				).submissionByRequest(
					(await this.nativeConversation()).id,
					operationId,
					BACKGROUND,
				);
				if (stored?.type !== "input" || stored.entry === undefined) return;
				const entry = stored.entry;
				storage.transactionSync(() => {
					const message = storage.kv.get<SessionMessage>(key);
					if (!message) return;
					storage.kv.put(`pi-ui-entry:${entry}`, message);
					storage.kv.delete(key);
				});
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	// Read per entry, not cached: a facet shares its isolate's memory with its
	// parent and sibling facets, and a long conversation has many displays.
	projectDisplayMessage(entry: EntryRecord): SessionMessage | null {
		return (
			this.ctx.storage.kv.get<SessionMessage>(`pi-ui-entry:${entry.id}`) ??
			entrySessionMessage(entry)
		);
	}
	async clearHistory(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				await this.session.clearMessages();
				const { kv } = this.ctx.storage;
				for (const prefix of ["pi-ui-operation:", "pi-ui-entry:"]) {
					for (;;) {
						const batch = [...kv.list({ prefix, limit: 16 })];
						if (batch.length === 0) break;
						for (const [key] of batch) kv.delete(key);
					}
				}
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/**
	 * The whole transcript, built per request and not kept: only a client
	 * asking for history pays for it, never a turn, alarm or facet wake.
	 */
	async historyMessages(): Promise<SessionMessage[]> {
		return withCoreStore(
			this.env,
			async () => {
				const entries = await (await this.nativePiSession()).messages();
				const results = new Map<string, ToolResultMessage>();
				for (const entry of entries)
					for (const message of entry.model ?? [])
						if (message.role === "toolResult")
							results.set(message.toolCallId, message);
				return entries.flatMap((entry) => {
					const message = this.displayMessage(entry, results);
					return message ? [message] : [];
				});
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/**
	 * One transcript message by id. Reads the single entry an answer id names
	 * instead of the whole transcript, so settling a turn stays bounded by
	 * that answer however long the conversation is (13baf3b5).
	 */
	async message(id: string): Promise<SessionMessage | null> {
		return withCoreStore(
			this.env,
			async () => {
				if (!/^\d+$/.test(id)) return null;
				const entry = await this.entryById(Number(id) as EntryId);
				if (!entry) return null;
				const results = new Map<string, ToolResultMessage>();
				for (const message of entry.model ?? [])
					if (message.role === "toolResult")
						results.set(message.toolCallId, message);
				const message = this.displayMessage(entry, results);
				return message?.id === id ? message : null;
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private displayMessage(
		entry: EntryRecord,
		results: ReadonlyMap<string, ToolResultMessage>,
	): SessionMessage | null {
		const message = this.appProjection.message(entry);
		if (!message) return null;
		if (this.ctx.storage.kv.get(`pi-ui-entry:${entry.id}`)) return message;
		return {
			...message,
			parts: message.parts.map((part) => {
				const result = part.toolCallId
					? results.get(part.toolCallId)
					: undefined;
				return result
					? {
							...part,
							state: result.isError ? "output-error" : "output-available",
							output: result.content,
						}
					: part;
			}),
		};
	}

	/** Call under the existing facet's configuration gate, before submit. */
	async configurePiTurn(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				if (!(await this.waitUntilStable({ timeout: 30_000 }))) {
					throw new Error(
						"Pi conversation has unfinished work; configuration denied",
					);
				}
				this.piRegistry.install(await this.piExtension());
				await (
					await this.nativeConversation()
				).configure(await this.piConfiguration(), BACKGROUND);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private async assertConfiguredSubmission(
		operationId: string,
		message: SessionMessage,
	): Promise<void> {
		if (!this.admissionAdapter) return;
		const binding = this.ctx.storage.kv.get<{ operationId: string }>(
			"pi-admitted-operation:v1",
		);
		if (!binding) throw new Error("Native input has no accepted operation");
		const accepted = await this.admissionAdapter.lookupAcceptedTurn(
			binding.operationId,
		);
		const row = admissionIdentity(this.ctx.storage, binding.operationId);
		if (!row) throw new Error("Native input has no immutable accepted payload");
		const source = JSON.parse(row.input) as {
			parentRunId: string;
			configuration: ConfiguredConversationTurn["configuration"];
			turn: ConfiguredConversationTurn;
		};
		const pending = await this.ctx.storage.get<{
			submissionId: string;
			configuration: ConfiguredConversationTurn["configuration"];
			turnInput: Pick<
				ConfiguredConversationTurn,
				"text" | "images" | "imageRefs"
			>;
		}>("pi-facet-pending-submission");
		const equal = (a: unknown, b: unknown) =>
			admissionJson(a) === admissionJson(b);
		if (
			!pending ||
			pending.submissionId !== binding.operationId ||
			pending.configuration.runId !== source.parentRunId ||
			pending.configuration.sessionKey !== accepted.sessionKey ||
			!equal(pending.configuration, source.configuration) ||
			pending.turnInput.text !== source.turn.text ||
			!equal(pending.turnInput.images, source.turn.images) ||
			!equal(pending.turnInput.imageRefs, source.turn.imageRefs)
		)
			throw new Error("Native input changed accepted configuration or payload");
		let parts: SessionMessagePart[];
		if (operationId === binding.operationId) {
			parts = [
				{ type: "text", text: pending.turnInput.text },
				...(pending.turnInput.images ?? []).map((image) => ({
					type: "file" as const,
					mediaType: image.mediaType,
					filename: image.fileName,
					url:
						image.kind === "url"
							? image.data
							: `data:${image.mediaType};base64,${image.data}`,
				})),
				...(pending.turnInput.imageRefs ?? []).map((ref) => ({
					type: "file" as const,
					mediaType: ref.mediaType,
					filename: ref.fileName,
					url: workflowImageUri(ref),
				})),
			];
		} else if (operationId === `${binding.operationId}:final-report`) {
			const stop = (this.state as { finalReportStop?: FinalReportStop | null })
				.finalReportStop;
			if (!stop?.reason)
				throw new Error("Native final report has no owned stop");
			parts = [{ type: "text", text: finalReportPrompt(stop) }];
		} else
			throw new Error("Native submission is outside the accepted operation");
		if (
			message.id !== `${operationId}:user` ||
			message.role !== "user" ||
			!equal(message.parts, parts)
		)
			throw new Error("Native submitted message changed accepted input");
	}

	async submitMessages(
		messages: readonly SessionMessage[],
		options: ChatOptions & { submissionId?: string; signal?: AbortSignal } = {},
	): Promise<{ submissionId: string }> {
		return withCoreStore(
			this.env,
			async () => {
				await this.assertFacetRuntimeDispatch();
				// Existing durable facet callers submit exactly one user row per operation.
				if (messages.length !== 1 || messages[0]?.role !== "user") {
					throw new Error("Pi submission requires exactly one user message");
				}
				const operationId =
					options.submissionId ?? options.requestId ?? messages[0].id;
				await this.assertConfiguredSubmission(operationId, messages[0]);
				await this.ctx.storage.put(
					`pi-operation-conversation:${operationId}`,
					(await this.nativeConversation()).id,
				);
				const session = await this.nativePiSession();
				const input = await this.appProjection.input(messages[0]);
				options.signal?.throwIfAborted();
				const receipt = await session.submit(input, { operationId });
				return { submissionId: receipt.operationId };
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async waitForSubmission(
		submissionId: string,
	): Promise<PiSubmissionInspection> {
		return withCoreStore(
			this.env,
			async () => {
				// PiHarness wait validates session ownership; it never selects latest answer.
				const terminal = await (
					await this.nativePiSession()
				).wait(submissionId);
				await this.retainSubmissionDisplay(submissionId);
				const storage = await this.piHarness.storage();
				const conversation = await this.nativeConversation();
				const stored = await storage.submissionByRequest(
					conversation.id,
					submissionId,
					BACKGROUND,
				);
				if (terminal.status !== "done") {
					return {
						submissionId,
						status: "failed",
						error:
							stored && "detail" in stored && typeof stored.detail === "string"
								? stored.detail
								: terminal.reason,
					};
				}
				if (
					!stored ||
					stored.status !== "done" ||
					stored.type !== "input" ||
					stored.answer === undefined
				) {
					throw new Error("Settled Pi input has no owned assistant entry");
				}
				const answer = await this.entryById(stored.answer);
				const message = answer && this.appProjection.message(answer);
				if (!message || message.role !== "assistant")
					throw new Error("Pi answer is not an assistant entry");
				return { submissionId, status: "completed", messageId: message.id };
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async cancelPiTurn(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				await (await this.nativePiSession()).abort();
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async waitUntilStable(options: { timeout: number }): Promise<boolean> {
		return withCoreStore(
			this.env,
			async () => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), options.timeout);
				try {
					await (
						await this.nativeConversation()
					).waitForIdle({
						...BACKGROUND,
						abortSignal: controller.signal,
					});
					return true;
				} catch (error) {
					if (controller.signal.aborted) return false;
					throw error;
				} finally {
					clearTimeout(timer);
				}
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async entryById(id: EntryId): Promise<EntryRecord | undefined> {
		return withCoreStore(
			this.env,
			async () => {
				const page = await (
					await this.nativeConversation()
				).entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BACKGROUND);
				return page.items[0];
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async onPiMessagesCleared(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
}
