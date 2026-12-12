import {
	PiApplicationSession,
	entrySessionMessage,
} from "./pi-session-messages";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { type NativeRootProof } from "./runtime-inference-origin";
import { logTediPiReport } from "./runtime-failure-log";
import { createPiTelemetry } from "./pi-telemetry";
import type { ConfiguredConversationTurn } from "./conversation-facet";
import { workflowImageUri } from "./workflow-image-handoff";
import { type FinalReportStop, finalReportPrompt } from "./facet-turn-stop";
import { type FacetAdmissionCustody } from "./runtime-admission-do";
import { InertRuntimeDO, requiresInertReceiver } from "./inert-runtime-do";
import { readFacetLegacyCensus, type LegacyFacetCensus } from "./legacy-census";
import type { AdmissionOwner } from "./runtime-admission";
export type FacetAdmissionResponse =
	| { enabled: false; root?: NativeRootProof; custody?: FacetAdmissionCustody }
	| {
			enabled: true;
			root?: NativeRootProof;
			owner: AdmissionOwner;
			parentGeneration: number;
			principalId: string;
			custody: FacetAdmissionCustody;
	  };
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
import {
	PiFacetAdmission,
	admissionIdentity,
	admissionJson,
} from "./pi-facet-admission";
import { piNativeSession } from "./pi-native-session";
import {} from "./pi-parent-services";
import {
	Sessions,
	type SessionMessage,
	type SessionMessagePart,
} from "agents/sessions";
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

/** Read-only old Sessions are used solely for idempotent passive migration. */
export abstract class PiAgent<
	Env extends Cloudflare.Env,
	State,
> extends PiFacetAdmission<Env, State> {
	protected readonly legacySessions = new Sessions();
	protected readonly piRegistry: Registry = createRegistry();
	private projectionReady?: PiApplicationProjection;
	private imported?: Promise<void>;
	private messageCache: SessionMessage[] = [];
	private readonly uiDisplays = new Map<number, SessionMessage>();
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
		// Legacy storage goes first. PiHarness's onStart supplies durable wake/recovery.
		this.lifecycle.use(this.legacySessions).use(this.piHarness);
	}

	/** Census read for a facet that is already running; synchronous so it starts nothing. */
	legacyCensusFacet(): LegacyFacetCensus {
		return readFacetLegacyCensus(this.ctx.storage, "runtime");
	}

	get messages(): SessionMessage[] {
		return this.messageCache;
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

	async importLegacyHistory(): Promise<void> {
		return piNativeSession.importLegacyHistory(this);
	}

	private async performLegacyImport(): Promise<void> {
		return piNativeSession.performLegacyImport(this);
	}

	private async assertLegacySubmissionsSettled(): Promise<void> {
		return piNativeSession.assertLegacySubmissionsSettled(this);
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
				const original = await this.ctx.storage.get<SessionMessage>(
					`pi-ui-operation:${operationId}`,
				);
				if (!original) return;
				const stored = await (
					await this.piHarness.storage()
				).submissionByRequest(
					(await this.nativeConversation()).id,
					operationId,
					BACKGROUND,
				);
				if (!stored || stored.type !== "input" || stored.entry === undefined)
					return;
				await this.ctx.storage.put(`pi-ui-entry:${stored.entry}`, original);
				this.uiDisplays.set(stored.entry, original);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	projectDisplayMessage(entry: EntryRecord): SessionMessage | null {
		return this.uiDisplays.get(entry.id) ?? entrySessionMessage(entry);
	}
	async clearHistory(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				await this.session.clearMessages();
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async historyMessages(): Promise<SessionMessage[]> {
		return withCoreStore(
			this.env,
			async () => {
				await this.importLegacyHistory();
				await this.refreshMessages();
				return [...this.messageCache];
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async refreshMessages(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				const entries = await (await this.nativePiSession()).messages();
				for (const entry of entries) {
					const display = await this.ctx.storage.get<SessionMessage>(
						`pi-ui-entry:${entry.id}`,
					);
					if (display) this.uiDisplays.set(entry.id, display);
				}
				const results = new Map<string, ToolResultMessage>();
				for (const entry of entries)
					for (const message of entry.model ?? [])
						if (message.role === "toolResult")
							results.set(message.toolCallId, message);
				this.messageCache = entries.flatMap((entry) => {
					const message = this.appProjection.message(entry);
					if (!message) return [];
					if (this.uiDisplays.has(entry.id)) return [message];
					return [
						{
							...message,
							parts: message.parts.map((part) => {
								const result = part.toolCallId
									? results.get(part.toolCallId)
									: undefined;
								return result
									? {
											...part,
											state: result.isError
												? "output-error"
												: "output-available",
											output: result.content,
										}
									: part;
							}),
						},
					];
				});
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/** Call under the existing facet's configuration gate, before submit. */
	async configurePiTurn(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				await this.importLegacyHistory();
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
			![source.turn.text, source.turn.firstTurnText].includes(
				pending.turnInput.text,
			) ||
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
		options: ChatOptions & { submissionId?: string } = {},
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
				await this.importLegacyHistory();
				await this.ctx.storage.put(
					`pi-operation-conversation:${operationId}`,
					(await this.nativeConversation()).id,
				);
				const receipt = await (
					await this.nativePiSession()
				).submit(await this.appProjection.input(messages[0]), { operationId });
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
				await this.refreshMessages();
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
