import { AgentTediDOHostMethods } from "./do-host-methods";
import { runtimeCognitiveStores } from "./runtime-cognitive-stores";
import { guestTurnHost, runtimeGuestTurns } from "./runtime-guest-turns";
import { runtimeHosts } from "./runtime-hosts";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createDbSession } from "@tedix/db/client";
import { withOrganizationStorageWrite } from "@tedix/db/queries/deletion-inventory";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { dailyLogHasWork } from "./runtime-memory-effects";
import {
	type EvaluationOutcome,
	type EvaluationDispatchEvidence,
} from "./evaluation-evidence";
import {
	recordEvaluationContext,
	recordEvaluationModelReceipt,
	type EvaluationRecordingHost,
} from "./evaluation-recording";
import { recordMaintenanceScheduleError } from "./runtime-diagnostics";
import { createObjectStoreTools } from "./object-store-tools";
import { PageToolBroker } from "@tedix/chat-transport/page-tool-broker";
import {
	type GuestBrowserViewer,
	type GuestToolCatalogInput,
	type GuestToolRunInput,
	type GuestTurnLearnInput,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { EditableCronWake } from "./editable-cron-jobs";
import { createR2SqlTools } from "./r2-sql-tools";
import { runtimeChannels, type RuntimeChannelsHost } from "./runtime-channels";
import { cleanupOrphanSchedules } from "./orphan-schedules";
import {
	type CronFireOutcome,
	type CronFireRow,
	type RuntimeCronHost,
} from "./runtime-cron";
import { onCronFire } from "./cron-fire";
import { onEditableCronWake } from "./editable-crons";
import { identityValue } from "./facet-turn-context";
import {
	runtimeFacetTurns,
	type RuntimeFacetTurnsHost,
} from "./runtime-facet-turns";
import { runtimeMemory, type RuntimeMemoryHost } from "./runtime-memory";
import type { LearningTraceJob } from "./runtime-memory-reflect";
import {
	type ActiveTurnBinding,
	INITIAL_STATE,
	type State,
} from "./runtime-state";
import {
	meshInject,
	type MeshInjectInput,
	type MeshInjectResult,
	MeshSendWindow,
} from "./runtime-mesh";
import {
	runtimeParentTurns,
	type RuntimeParentTurnsHost,
} from "./runtime-parent-turns";
import { type RuntimeRepositoryHost } from "./runtime-repository";
import type { RuntimeRequestHost } from "./runtime-request-handler";
import {
	runtimeToolAuthority,
	type RuntimeToolAuthorityHost,
} from "./runtime-tool-authority";
import { type RuntimeTraceHost } from "./runtime-trace";
import { runtimeWorkflow, type RuntimeWorkflowHost } from "./runtime-workflow";
import { runtimeWorkflowImages } from "./runtime-workflow-images";
import {
	runtimeWorkstation,
	type RuntimeWorkstationHost,
} from "./runtime-workstation";
import { ActionReceiptJournal } from "./action-receipts";
import type { BridgeTurnInput, RecentTurn } from "./bridge-turn-input";
import { FacetDispatchJournal } from "./facet-dispatch-journal";
import { InertRuntimeDO, requiresInertReceiver } from "./inert-runtime-do";
import { readStoredRuntimeAdmission } from "./runtime-admission-do";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import { createSkillReadTool } from "./skill-read";
import { WorkflowImageCleanup } from "./workflow-image-cleanup";
import { validateRuntimeStateChange } from "./runtime-state-validation";
import { NativeAcpChannel } from "./acp-channel";
import {
	type MaintenancePayload,
	ParentMaintenanceServices,
} from "./pi-parent-maintenance";
import { PiTelegram } from "./pi-telegram";
import { RuntimeConfigCache } from "./runtime-config-cache";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { type CompiledDirective } from "@tedix/context-core/compiler";
import { type RetrievableSkill } from "@tedix/context-core/skill-retrieval";
import {
	auditMemoryGraph,
	type BrainAuditInput,
} from "@tedix/db/queries/memory-audit";
import { SessionHarness } from "@tedix/tedi-session/session-harness";
import { TediSessionRepo } from "@tedix/tedi-session/session-repo";
import type {
	Connection,
	ConnectionContext,
	FiberRecoveryContext,
	FiberRecoveryResult,
	Schedule,
} from "agents";
import type { AgentEmail } from "agents/email";
import { tool, type ToolSet } from "ai";
import { agentMemoryProfileName } from "@tedix/api-contract/utils/agent-memory";
import { DoDedupStore } from "./brain-bridge-do";
import type { DoBrainDigestStore } from "./brain-digest-store-do";
import { type BrainDigest } from "./brain/brain-digest";
import type { HttpPlatformClient } from "./brain/platform-client";
import { DoBrowserBudgetStore } from "./browser-budget-store-do";
import { createTediBrowser, type TediBrowserSession } from "./browser-session";
import { persistentBrowserEgress } from "./browser-egress-policy";
import { ChatStreamHub } from "./chat-stream-hub";
import { PoppyRuntime } from "./poppy-runtime";
import {
	K2DerivedRuntimeEventPublisher,
	type K2StreamBinding,
} from "./k2-derived-events";
import { ConversationFacet } from "./conversation-facet";
import { type CronFirePayload } from "./cron";
import type { DoCrystallizationStateStore } from "./crystallization-store-do";
import { type DelegatedTurnAuthority } from "./delegation-authority";
import type { DoDirectiveStore } from "./directive-store-do";
import { ComputerCodeRouting } from "./computer-codemode-routing";
import {
	computerRepositoryReader,
	computerRepositoryGitReader,
} from "./computer-repository-readers";
import { createComputerRepoTools } from "./computer-repo-tools";
import {
	type ComputerWorkspaceScope,
	OPERATOR_COMPUTER_SCOPE,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import { KeyedFacetTurnGate } from "./facet-turn-gate";
import { FacetTurnAdmission } from "./facet-turn-admission";
import {
	type PiStepReceipt,
	type PiStepReservation,
} from "./pi-turn-accounting";
import { ArtifactContributionReceipts } from "./artifact-contribution-receipts";
import {
	type FacetWorkflowTurnInput,
	type FacetWorkflowTurnResult,
} from "./delegated-work-lease";
import { buildRunId, readDurableLedgerState } from "./ledger-mirror";
import { LedgerSequence } from "./ledger-sequence";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { CRON_TOOL_DESCRIPTION, cronToolInput } from "./cron-tool-input";
import { NativeToolLedger } from "./native-tool-ledger";
import {
	LEDGER_OUTBOX_REDRIVE_SECONDS,
	RuntimeEventOutbox,
} from "./runtime-event-outbox";
import type { ArtifactsPushReceipt } from "./artifacts-git";
import type { DoRationaleStateStore } from "./rationale-store-do";
import {
	DoSkillGuidanceStore,
	SkillGuidanceTurnGate,
} from "./skill-guidance-store-do";
import { DoSkillRetrievalCorpusStore } from "./skill-retrieval-corpus-store-do";
import type { DoWorkItemPromotionStore } from "./work-item-promotion-store-do";
import { type WorkflowDispatchContext } from "./workflow-start-watchdog";
import { logStorageResetsAtEntries } from "./storage-reset-log";
import { workstationProvisioningRecoveryInput } from "./workstation-provisioning";
import { WORKSTATION_PROVISION_FIBER_NAME } from "./workstation-provisioning-attempt";
import { type WorkstationTurnContext } from "./workstation-turn-context";

const DEFAULT_R2_SQL_TABLE = "default.mcp_tool_calls";

type OptionalPrimitiveEnv = {
	R2_SQL_TABLE?: string;
	R2_SQL_WAREHOUSE?: string;
	CF_R2_SQL_TOKEN?: string;
};

export class AgentTediDO extends AgentTediDOHostMethods {
	protected parentTurnsHost(): RuntimeParentTurnsHost {
		return runtimeHosts.parentTurnsHost(this);
	}
	protected toolAuthorityHost(): RuntimeToolAuthorityHost {
		return runtimeHosts.toolAuthorityHost(this);
	}
	protected workstationHost(): RuntimeWorkstationHost {
		return runtimeHosts.workstationHost(this);
	}
	protected channelsHost(): RuntimeChannelsHost {
		return runtimeHosts.channelsHost(this);
	}

	protected repositoryHost(): RuntimeRepositoryHost {
		return runtimeHosts.repositoryHost(this);
	}

	protected facetTurnsHost(): RuntimeFacetTurnsHost {
		return runtimeHosts.facetTurnsHost(this);
	}

	protected traceHost(): RuntimeTraceHost {
		return runtimeHosts.traceHost(this);
	}

	protected workflowHost(): RuntimeWorkflowHost {
		return runtimeHosts.workflowHost(this);
	}

	protected memoryHost(): RuntimeMemoryHost {
		return runtimeHosts.memoryHost(this);
	}

	protected cronHost(): RuntimeCronHost {
		return runtimeHosts.cronHost(this);
	}

	private readonly poppy = new PoppyRuntime({
		storage: this.ctx.storage,
		organizationId: () => this.state.orgId,
		queue: (conversationId) =>
			this.queue(
				"onPoppyDrain",
				{ conversationId },
				{ retry: { maxAttempts: 5 } },
			),
		run: async (turn) => {
			await this.ensureModelPolicy();
			return this.runConversationFacetTurn(turn);
		},
	});
	async onPoppyDrain(payload: { conversationId: string }): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				await this.poppy.drain(payload.conversationId);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private requestHost(): RuntimeRequestHost {
		return runtimeHosts.requestHost(this);
	}

	protected override async onBeforeFacetLifecycleAlarm(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				const admission = readStoredRuntimeAdmission(
					this.ctx.storage,
					this.ctx.id.toString(),
				);
				if (admission && admission.state !== "active")
					throw new Error(
						"Facet lifecycle dispatch denied by original parent admission",
					);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private nativeTelegramInstance: PiTelegram | null = null;
	private nativeTelegramConfigKey: string | null = null;
	private readonly maintenance = new ParentMaintenanceServices({
		...this.parentServiceAdmission(),
		storage: this.ctx.storage,
		schedule: (at, callback, payload, options) =>
			this.schedule(at, callback, payload, options),
		scheduleEvery: (interval, callback, payload, options) =>
			this.scheduleEvery(interval, callback, payload, options),
		getScheduleById: (id) => this.getScheduleById(id),
		cancelSchedule: (id) => this.cancelSchedule(id),
		listSchedules: () => this.listSchedules(),
		dailyLogHasWork: () => dailyLogHasWork(this.memoryHost()),
		isCanonical: async () => {
			try {
				return !(await this.cleanupOrphanSchedules()).orphaned;
			} catch (error) {
				logTediRuntimeFailure("tedi.runtime.alarm_telemetry_failed", error);
				return false;
			}
		},
		run: (task, operation) => this.runMaintenanceEffects(task, operation),
	});
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		// A non-admitted or sealed object never runs Agent or Pi code.
		if (requiresInertReceiver(ctx.storage, ctx.id.toString()))
			return new InertRuntimeDO(ctx, env) as unknown as AgentTediDO;
		super(ctx, env);
		this.lifecycle.use(this.tediBrowser);
	}
	override async onStart(): Promise<void> {
		await withCoreStore(
			this.env,
			() => this.ensureIdentity(),
			(promise) => this.ctx.waitUntil(promise),
		);
		// The Agents startup gate blocks all incoming RPCs. Recovery can wait
		// on storage and scheduling, but it is not needed to serve a turn.
		this.ctx.waitUntil(
			withCoreStore(
				this.env,
				async () => {
					if (await this.maintenance.ensure())
						this.ctx.waitUntil(this.eventOutbox.ensureRedrive());
					const telegram = await this.nativeTelegram();
					if (telegram) this.ctx.waitUntil(telegram.recoverPending());
					await this.poppy.recover();
				},
				(promise) => this.ctx.waitUntil(promise),
			).catch((error) =>
				logTediRuntimeFailure("tedi.runtime.startup_recovery_failed", error),
			),
		);
	}
	async onParentMaintenance(
		payload: MaintenancePayload,
		schedule: Schedule<MaintenancePayload>,
	): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				await this.maintenance.run(payload, schedule);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private readonly acpChannel = new NativeAcpChannel({
		storage: this.ctx.storage,
		identity: () => ({ orgId: this.state.orgId, tediId: this.state.tediId }),
		waitUntil: (promise) => this.ctx.waitUntil(promise),
		connections: () => this.getConnections(),
		facet: (sessionKey) =>
			this.subAgent(
				ConversationFacet,
				sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_"),
			),
		runId: (clientRequestId) =>
			buildRunId(this.state.tediId, clientRequestId, "chat"),
		cancelRun: async (runId, reason) => {
			await this.recordWorkflowCancellation(runId);
			this.activeTurnAborts
				.get(runId)
				?.abort(new DOMException(reason, "AbortError"));
			await this.cascadeCancelFanout(runId);
		},
		streamChatTurn: (input) => this.streamChatTurn(input),
		onError: (error) =>
			logTediRuntimeFailure("tedi.runtime.acp_stream_error", error),
	});
	/** Agents lifecycle remains on the parent; channel parsing lives beside it. */
	override async onMessage(
		connection: Connection,
		raw: string | ArrayBuffer,
	): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				if (!(await this.acpChannel.onMessage(connection, raw)))
					await super.onMessage(connection, raw);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	initialState: State = INITIAL_STATE;
	messageConcurrency = "queue" as const;
	/**
	 * Per-conversation SSE stream hub for Tedix OS chat.
	 * The chat turn pump emits every `{kind}` frame here (not to a raw response
	 * controller), so a reconnecting `EventSource` — GET `/__internal/chat/stream`
	 * with `Last-Event-ID` — replays exactly the missed frames then continues
	 * live, with no lost/dup deltas. In-memory + single-instance (one DO per
	 * tedi, `messageConcurrency="queue"`); a resume after DO eviction sees no
	 * buffer and the client re-sends (see the GET handler's `no-run` branch).
	 */
	private readonly chatStreamHub = new ChatStreamHub();
	/** Relays host page tool calls for embedded widget turns; never runs them. */
	private readonly pageToolBroker = new PageToolBroker();
	private sseFrameEncoder?: TextEncoder;

	override async onFiberRecovered(
		ctx: FiberRecoveryContext,
	): Promise<FiberRecoveryResult | undefined> {
		return withCoreStore(
			this.env,
			async () => {
				if (
					ctx.name !== WORKSTATION_PROVISION_FIBER_NAME &&
					!ctx.name.startsWith(`${WORKSTATION_PROVISION_FIBER_NAME}:`)
				) {
					const telegram = await this.nativeTelegram();
					return (
						(await telegram?.onFiberRecovered(ctx)) ??
						(await super.onFiberRecovered(ctx)) ??
						undefined
					);
				}
				const input = workstationProvisioningRecoveryInput(ctx);
				if (!input) {
					return {
						error:
							"Workstation provisioning fiber has no persisted lease receipt",
						status: "error",
					};
				}
				try {
					const snapshot = await this.reconcileWorkstationUntilSettled(input, {
						checkpoint: () => undefined,
					});
					return { snapshot, status: "completed" };
				} catch (error) {
					return { error, snapshot: input, status: "error" };
				}
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/** Default retry and alarm-boundary recovery options. */
	static options = {
		retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 3000 },
		// SDK default is 3; keep explicit so DO alarm OOM circuit-breaker behavior
		// is visible in code review instead of depending on a drifting package default.
		maxAlarmMemoryLimitStrikes: 3,
	};

	// ===========================================================================
	// Lifecycle + stores
	// ===========================================================================

	protected override _emit(
		type: string,
		payload: Record<string, unknown> = {},
	): void {
		super._emit(type as never, payload);
		if (type === "alarm:memory_limit_reset") {
			this.ctx.waitUntil(
				withCoreStore(
					this.env,
					() => this.recordAlarmMemoryLimitResetTelemetry(payload),
					(promise) => this.ctx.waitUntil(promise),
				),
			);
		}
		if (type === "schedule:error")
			this.ctx.waitUntil(
				withCoreStore(
					this.env,
					() => recordMaintenanceScheduleError(this.memoryHost(), payload),
					(promise) => this.ctx.waitUntil(promise),
				),
			);
	}

	private readonly meshSendWindow = new MeshSendWindow();

	/**
	 * DO-local mutex serializing daily-log commits to the per-tedi CF
	 * Artifacts repo. Git pushes from two concurrent flushes would race
	 * the read-modify-write on `workspace/daily/{date}.md` and force the
	 * loser into a non-fast-forward push. We promise-chain every flush so
	 * the alarm-tick and threshold-eager paths never overlap. In-memory
	 * only — there is at most one DO instance per tedi.
	 */
	private dailyLogWriteLock: Promise<void> = Promise.resolve();

	private platformClient: HttpPlatformClient | null = null;
	/** Always-available per-tedi durable Code Mode handle (no rollout flag). */
	private readonly computerCodeRouting = new ComputerCodeRouting(
		this.ctx.storage,
		(scope) => this.getDurableCodemodeRuntime(scope),
	);
	/** Cached DO-SQLite-backed dedup store for the bridge. */
	private dedupStore: DoDedupStore | null = null;
	/** Cached DO-SQLite-backed atomic Browser Run daily budget store. */
	private browserBudgetStore: DoBrowserBudgetStore | null = null;
	/**
	 * The tedi's named persistent browser, installed on this DO's Lifecycle.
	 * Provider options read current governance per launch since config loads
	 * after the constructor, where `lifecycle.use()` must run.
	 */
	private readonly tediBrowser = createTediBrowser({
		binding: this.env.BROWSER,
		keepAliveMs: () => {
			const policy = this.state.toolPolicy?.browserSession;
			return policy?.mode === "persistent" ? policy.keepAliveMs : undefined;
		},
		guardrails: () => {
			const egress = persistentBrowserEgress([
				this.state.organizationBrowserEgress,
				this.state.toolPolicy?.browserEgress,
			]);
			return egress.enforceable && egress.allowedDomains
				? { allowedDomains: egress.allowedDomains }
				: undefined;
		},
	});
	/** Cached browser session so tools and operator takeover share one session store. */
	private browserSession: TediBrowserSession | null = null;
	/** Cached DO-SQLite-backed rationale state store. */
	private rationaleStore: DoRationaleStateStore | null = null;
	/** Cached DO-SQLite-backed crystallization (auto-skill) state store. */
	private crystallizationStore: DoCrystallizationStateStore | null = null;
	/** Cached DO-SQLite-backed Work Item promotion idempotency store. */
	private workItemPromotionStore: DoWorkItemPromotionStore | null = null;
	/** Cached DO-SQLite-backed compiled-directive store. */
	private directiveStore: DoDirectiveStore | null = null;
	/** In-memory cache of compiled directives, injected into the system prompt. */
	private compiledDirectives: CompiledDirective[] = [];
	private directivesLoaded = false;
	/** Cached DO-SQLite-backed brain-digest store (stable top-K memory summary). */
	private brainDigestStore: DoBrainDigestStore | null = null;
	/** In-memory cache of the compiled brain digest, injected into the system prompt. */
	private brainDigest: BrainDigest | null = null;
	private brainDigestLoaded = false;
	/** Cached DO-SQLite-backed skill guidance store (compact per-turn skill discovery block). */
	private skillGuidanceStore: DoSkillGuidanceStore | null = null;
	/** In-memory cache of the compact skill guidance text (loaded from DO SQLite). */
	private skillGuidanceText: string | null = null;
	private skillGuidanceLoaded = false;
	/**
	 * Per-turn guidance freshness policy (serve cached, refresh behind the turn,
	 * bounded negative cache). Lazy so `this.ctx` is bound when it is built.
	 */
	private skillGuidanceGate: SkillGuidanceTurnGate | null = null;
	/** Cached DO-SQLite-backed act-time skill-retrieval corpus store (AWM retrieve leg). */
	private retrievalCorpusStore: DoSkillRetrievalCorpusStore | null = null;
	/** In-memory cache of the retrieval corpus (loaded from DO SQLite). */
	private retrievalCorpus: RetrievableSkill[] | null = null;
	private retrievalCorpusLoaded = false;
	/** One corpus warm attempt per DO instance when the cache has never been built. */
	private retrievalCorpusWarmAttempted = false;
	/** Cached MCP client runtime for assigned Tedix MCP servers. */
	private mcpRuntime: AgentMcpRuntime | null = null;

	/**
	 * Durable-first publication for cognitive-runtime ledger events. Observational
	 * step/tool rows go through `publish()` (local put, background API write) so a
	 * ~1s ledger RPC no longer sits between two model rounds; terminal lifecycle
	 * rows keep their long-budget survival lane. See `runtime-event-outbox.ts`.
	 */
	/**
	 * `tool.started` / `tool.completed` / `tool.failed` for NATIVE tools
	 * (Computer `exec`, file tools, artifacts, browser, ...). MCP tools ledger
	 * themselves inside `TedixMcpRuntime.executeTool`; every other tool call
	 * crosses `executeFacetTool`, which brackets execution through this ledger. See `native-tool-ledger.ts`.
	 */
	private readonly artifactContributionReceipts =
		new ArtifactContributionReceipts(this.ctx.storage);
	private readonly actionReceiptJournal = new ActionReceiptJournal(
		this.ctx.storage,
	);
	private readonly publishRuntimeObservation = async (
		event: TediRuntimeEvent,
	) => {
		await this.actionReceiptJournal.record(event);
		return this.eventOutbox.publish(
			await this.artifactContributionReceipts.decorate(event),
		);
	};
	private readonly nativeToolLedger = new NativeToolLedger(
		this.publishRuntimeObservation,
	);

	private readonly eventOutbox = new RuntimeEventOutbox({
		storage: this.ctx.storage,
		waitUntil: (promise) => this.ctx.waitUntil(promise),
		platform: () => this.getPlatformClient(),
		onTerminal: (runId) => this.artifactContributionReceipts.release(runId),
		derivedEvents: (() => {
			const stream = (
				this.env as Cloudflare.Env & {
					RUNTIME_DERIVED_EVENTS?: K2StreamBinding;
				}
			).RUNTIME_DERIVED_EVENTS;
			return stream ? new K2DerivedRuntimeEventPublisher(stream) : undefined;
		})(),
		scheduleRedrive: async () => {
			await this.schedule(
				LEDGER_OUTBOX_REDRIVE_SECONDS,
				"redriveLedgerOutbox",
				{},
				{ idempotent: true, retry: { maxAttempts: 3 } },
			);
		},
	});
	/** Active AI-SDK turn binding used by nested tools/subagents for ledger rows. */
	private activeTurnBinding: ActiveTurnBinding | null = null;

	/**
	 * In-memory budget tracker for concurrent work-item fan-out (Phase 0/1).
	 * Maps childRunId → workflowInstanceId for each live fan-out slot.
	 * Bounded by {@link getMaxConcurrentWorkItems}. Reset on DO restart
	 * (intentional: the underlying workflow instances are durable; the budget is
	 * a per-instance soft cap). Safe as a plain Map because the DO is
	 * single-threaded and messageConcurrency="queue" serializes the entry point
	 * that writes it.
	 */
	private readonly liveWorkItemSlots = new Map<string, string>();

	/**
	 * Per-turn AbortControllers keyed by `runId` (#4/#6). Each tool-dispatching
	 * turn entry (facet chat turns and other tool-dispatching entries)
	 * registers one on entry and deletes it in `finally`; the controller's signal
	 * is composed into every `onToolCall` so an aborted turn frees in-flight tool
	 * calls immediately. `/__internal/cancel` (#6) trips the matching entry. A
	 * per-run Map (NOT the single `activeTurnBinding`) because one DO runs several
	 * fan-out workflows concurrently — a single field would clobber across runs.
	 * Best-effort: a missing entry is a no-op (degrades to prior behavior).
	 */
	private readonly activeTurnAborts = new Map<string, AbortController>();

	private runtimeConfigCache = new RuntimeConfigCache();

	/** Monotonic sequence for `context.injected` directive-usage ledger events. */
	private directiveEventSequence = 400;
	/**
	 * Monotonic sequence for `context.injected` skill-retrieval ledger events.
	 * Starts in its own band so (runId, sequence) never collides with turn
	 * events or the directive band above.
	 */
	private skillRetrievalEventSequence = 700;
	/**
	 * The directives injected into THIS turn's prompt (captured in
	 * {@link directivesPromptAddendum}), carried to the post-turn influence check
	 * in {@link recordDirectiveInfluenceForTurn}. Holds the matched directives
	 * with their cache index so the post-turn path can recalibrate the same
	 * in-memory rows. A single field is safe because `messageConcurrency="queue"`
	 * serializes turns; cleared after each post-turn check (and in `beforeTurn`,
	 * defensively, in case a turn ends without an influence check).
	 */
	private lastInjectedDirectives: Array<{
		directive: CompiledDirective;
		index: number;
	}> | null = null;
	/**
	 * Sequence for `step.completed` per-step telemetry ledger events. Anchored
	 * to the wall clock, not to this instance: the step event id embeds the
	 * sequence, and an instance-local counter that restarts mid-run re-issues
	 * ids the ledger then drops on conflict. See `ledger-sequence.ts`.
	 */
	private readonly stepEventSequence = new LedgerSequence();
	private computerWorkspace(
		scope: ComputerWorkspaceScope,
	): ScopedComputerWorkspace {
		return new ScopedComputerWorkspace(
			this.env.TEDI_COMPUTER_WORKSPACE,
			this.env,
			scope,
			this.ctx.id.toString(),
			async () => {
				await this.ensureIdentity();
				if (!this.state.tediId)
					throw new Error("Computer workspace requires resolved tedi identity");
				return this.state.tediId;
			},
		);
	}
	/** Administrative workspace handle, backed by the isolated Workstation DO. */
	workspace = this.computerWorkspace(OPERATOR_COMPUTER_SCOPE).workspace;

	private getSqlRunner() {
		// Agent's `.sql` returns `Record<string, SqlStorageValue>[]`; the DO
		// stores only invoke it with templated literals and treat the result
		// as typed rows — compatible at runtime.
		return {
			sql: (
				strings: TemplateStringsArray,
				...values: (string | number | boolean | null)[]
			) => this.sql(strings, ...(values as never[])) as any,
		};
	}

	private getDedupStore(): DoDedupStore {
		if (!this.dedupStore) {
			this.dedupStore = new DoDedupStore(this.getSqlRunner());
		}
		return this.dedupStore;
	}

	private getBrowserBudgetStore(): DoBrowserBudgetStore {
		if (!this.browserBudgetStore) {
			this.browserBudgetStore = new DoBrowserBudgetStore(this.getSqlRunner());
		}
		return this.browserBudgetStore;
	}

	async reservePiStep(input: PiStepReservation) {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.reservePiStep.call(this.parentTurnsHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async recordPiStep(input: PiStepReceipt) {
		return withCoreStore(
			this.env,
			() => runtimeParentTurns.recordPiStep.call(this.parentTurnsHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/** A model switch requires a confirmed ledger write, including when the outbox is full. */
	async recordModelFallback(
		input: Parameters<typeof runtimeFacetTurns.recordModelFallback>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.recordModelFallback.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private getRationaleStore() {
		return runtimeCognitiveStores.getRationaleStore(this);
	}

	// ===========================================================================
	// Identity / governance / mesh
	// ===========================================================================

	private meshInject(input: MeshInjectInput): Promise<MeshInjectResult> {
		return meshInject(
			{ env: this.env, state: this.state, sendWindow: this.meshSendWindow },
			input,
		);
	}

	// ===========================================================================
	// Cognition addenda
	// ===========================================================================

	private getCrystallizationStore() {
		return runtimeCognitiveStores.getCrystallizationStore(this);
	}

	private getWorkItemPromotionStore() {
		return runtimeCognitiveStores.getWorkItemPromotionStore(this);
	}

	private getDirectiveStore() {
		return runtimeCognitiveStores.getDirectiveStore(this);
	}

	private getBrainDigestStore() {
		return runtimeCognitiveStores.getBrainDigestStore(this);
	}

	async onRefreshSkillGuidance(admittedRunId?: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onRefreshSkillGuidance.call(
					this.memoryHost(),
					admittedRunId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	// completeChatTurn removed: every Tedix OS SSE
	// turn — text and vision — now runs on ConversationFacet via Pi's
	// native task graph; the bespoke tool-completion loop had no callers left.

	// ===========================================================================
	// Identity / governance / mesh (resumed): provisioning + policy-pack crons
	// ===========================================================================

	/**
	 * Once-per-DO-instance guard for the policy-pack cron reconcile. In-memory, so
	 * a freshly rebound DO re-reconciles from D1.
	 */
	private cronReconcileDone = false;
	private cronReconcileQueue: Promise<void> = Promise.resolve();

	// ===========================================================================
	// Budgets / model policy
	// ===========================================================================

	getSystemPrompt(): string {
		return runtimeParentTurns.getSystemPrompt.call(this.parentTurnsHost());
	}

	private guestTurnHost() {
		return guestTurnHost(this);
	}
	async guestProfile(
		input: Parameters<typeof runtimeGuestTurns.guestProfile>[0],
	) {
		return runtimeGuestTurns.guestProfile.call(this.guestTurnHost(), input);
	}
	async guestToolCatalog(input: GuestToolCatalogInput) {
		return runtimeGuestTurns.guestToolCatalog.call(this.guestTurnHost(), input);
	}
	async guestToolRun(input: GuestToolRunInput, viewer?: GuestBrowserViewer) {
		return runtimeGuestTurns.guestToolRun.call(
			this.guestTurnHost(),
			input,
			viewer,
		);
	}
	async guestTurnLearn(input: GuestTurnLearnInput) {
		return runtimeGuestTurns.guestTurnLearn.call(this.guestTurnHost(), input);
	}

	// ===========================================================================
	// Tool groups
	// ===========================================================================

	/**
	 * In-session `cron` AI tool, so the tedi can manage its OWN schedules from
	 * chat ("remind me
	 * in an hour", "check the inbox every morning"). Wraps the same
	 * {@link cronTool} dispatcher the external /mcp surface uses (one
	 * implementation, two surfaces). Without this, the chat model only sees
	 * aggregated PLATFORM cron tools via Code Mode instead of this tedi's own
	 * scheduler state.
	 */
	private cronAiTool(boundSessionKey?: string): ToolSet {
		return {
			cron: tool({
				description: CRON_TOOL_DESCRIPTION,
				inputSchema: cronToolInput,
				execute: async (input) => this.cronTool(input, boundSessionKey),
			}),
		};
	}

	private skillReadTool(binding: ActiveTurnBinding | null): ToolSet {
		return {
			read_skill: createSkillReadTool(
				() => binding?.platform ?? this.getPlatformClient(),
			),
		};
	}

	/**
	 * One look at a detached command. Terminal wakes the tedi; anything else
	 * re-arms until the record is collected, abandoned, or the deadline passes.
	 */
	async onComputerExecutionWake(
		input: Parameters<typeof runtimeWorkstation.onComputerExecutionWake>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkstation.onComputerExecutionWake.call(
					this.workstationHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private workspaceAiTools(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ToolSet {
		const computer = this.computerWorkspace(scope);
		return {
			...computer.tools(),
			...createComputerRepoTools({
				load: (input) => this.repoLoadTool(input, computer),
				clone: (input) => this.repoCloneTool(input, computer),
				git: (input) => this.gitCliTool(input, computer),
				commit: (input) =>
					this.repoCommitProposeTool(input, {
						turnContext,
						scope,
						readRepoGit: computerRepositoryGitReader(
							(argv) => computer.git.cli({ argv, cwd: "repo" }),
							this.computerEnvironment(scope, null),
						),
						workspace: {
							readFile: computerRepositoryReader(
								computer.workspace,
								this.computerEnvironment(scope, null),
							),
						},
					}),
			}),
			...this.artifactRepoAiTools(computer, turnContext?.runId),
		};
	}
	private objectStoreAiTools(binding: ActiveTurnBinding | null): ToolSet {
		return createObjectStoreTools({
			withWrite: (write) => {
				const orgId = identityValue(this.state.orgId);
				if (!orgId) throw new Error("Organization identity is not resolved");
				return withOrganizationStorageWrite(
					createDbSession(this.env.DB, null, "first-primary").db,
					orgId,
					"r2",
					write,
				);
			},
			bucket: this.env.TEDI_STORAGE,
			bucketName: this.env.TEDI_STORAGE_BUCKET_NAME,
			ensureIdentity: () => this.ensureIdentity(),
			getTediId: () => identityValue(this.state.tediId),
			getSlug: () => this.state.slug,
			getPlatformClient: async () =>
				binding?.platform ?? (await this.getPlatformClient()),
			recordArtifact: (input) => this.recordArtifactTool(input, binding),
		});
	}
	private async brainAuditTool(input: BrainAuditInput): Promise<unknown> {
		try {
			await this.ensureIdentity();
			const organizationId = identityValue(this.state.orgId);
			const tediId = identityValue(this.state.tediId);
			if (!organizationId || !tediId) {
				return { ok: false, error: "identity_not_resolved" };
			}
			const { withCoreStore, coreQueryDb } =
				await import("@tedix/db/core-store/scope");
			return await withCoreStore(this.env, () =>
				auditMemoryGraph(
					{ db: coreQueryDb(this.env), organizationId, tediId },
					input,
				),
			);
		} catch (err) {
			console.warn("[brain_audit] unexpected error", {
				exception: exceptionTopology(err),
			});
			return { ok: false, error: "brain_audit_failed" };
		}
	}
	async repairCodemodeExecuteApproval(
		input: Parameters<
			typeof runtimeToolAuthority.repairCodemodeExecuteApproval
		>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeToolAuthority.repairCodemodeExecuteApproval.call(
					this.toolAuthorityHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private async agentMemoryProfile(): Promise<AgentMemoryProfile | null> {
		await this.ensureIdentity();
		const orgId = identityValue(this.state.orgId);
		const tediId = identityValue(this.state.tediId);
		if (!orgId || !tediId || !this.env.AGENT_MEMORY) return null;
		return this.env.AGENT_MEMORY.getProfile(
			agentMemoryProfileName(orgId, tediId),
		);
	}

	private r2SqlEnv() {
		const env = this.env as OptionalPrimitiveEnv;
		return {
			accountId: this.env.CF_ACCOUNT_ID,
			table: env.R2_SQL_TABLE || DEFAULT_R2_SQL_TABLE,
			token: env.CF_R2_SQL_TOKEN,
			warehouse: env.R2_SQL_WAREHOUSE,
		};
	}

	private r2SqlAiTool(): ToolSet {
		return createR2SqlTools({
			getConfig: () => this.r2SqlEnv(),
			getOrgId: () => identityValue(this.state.orgId),
		});
	}

	// ===========================================================================
	// Parent tool assembly
	// ===========================================================================

	getTools(
		scope: ComputerWorkspaceScope | null = null,
		binding: ActiveTurnBinding | null = null,
	): ToolSet {
		return runtimeToolAuthority.getTools.call(
			this.toolAuthorityHost(),
			scope,
			binding,
		);
	}

	/**
	 * Default-deny client-originated state writes (Stage 2d security hardening).
	 * Agents SDK `this.state` is bidirectional — a WS client can push a state
	 * update. The isolate stores IDENTITY (`tediId`/`orgId`/`slug`), the cached
	 * system prompt, ledger-dedupe sequences, and the session-turn cache in DO
	 * state; none of that may be mutated by a client. Only `source === "server"`
	 * (our own `setState`) is allowed; everything else is rejected before
	 * persistence/broadcast. Sync per the SDK contract; throwing aborts.
	 */
	override validateStateChange(
		nextState: State,
		source: Connection | "server",
	): void {
		validateRuntimeStateChange(nextState, source);
	}

	async assertChatTurnActive(runId: string | null | undefined): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.assertChatTurnActive.call(
					this.parentTurnsHost(),
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async getFacetAdmissionCustody(
		input: Parameters<typeof runtimeParentTurns.getFacetAdmissionCustody>[0],
	) {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.getFacetAdmissionCustody.call(
					this.parentTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async canRecoverChatTurn(runId: string): Promise<boolean> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.canRecoverChatTurn.call(
					this.parentTurnsHost(),
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async recordEvaluationContext(
		input: EvaluationDispatchEvidence,
	): Promise<void> {
		return withCoreStore(
			this.env,
			() => recordEvaluationContext(this.evaluationRecordingHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async recordEvaluationModelReceipt(input: EvaluationOutcome): Promise<void> {
		return withCoreStore(
			this.env,
			() => recordEvaluationModelReceipt(this.evaluationRecordingHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private evaluationRecordingHost(): EvaluationRecordingHost {
		return {
			env: this.env,
			state: this.state,
			storage: this.ctx.storage,
			assertChatTurnActive: (runId) => this.assertChatTurnActive(runId),
			getPlatformClient: () => this.getPlatformClient(),
		};
	}

	async recordFacetModelStep(
		input: Parameters<typeof runtimeParentTurns.recordFacetModelStep>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.recordFacetModelStep.call(
					this.parentTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override async onConnect(
		connection: Connection,
		ctx: ConnectionContext,
	): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				// Auth happened at the Worker edge before this upgrade was accepted.
				// We hydrate identity from the headers the parent Worker stamped on
				// the forwarded request. The auth subject is available on
				// `X-Tedi-Auth-Subject` if any downstream handler needs it.
				await this.ensureIdentity(this.hintsFromHeaders(ctx.request.headers));
				await this.acpChannel.onConnect(connection, ctx.request);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override async onClose(
		connection: Connection,
		code: number,
		reason: string,
		wasClean: boolean,
	): Promise<void> {
		await this.acpChannel.onClose(connection);
		await super.onClose(connection, code, reason, wasClean);
	}

	/** Report server and socket errors without interrupting SDK close or recovery. */
	override onError(
		...args: [error: unknown] | [connection: Connection, error: unknown]
	): void {
		if (args.length === 2) {
			logTediRuntimeFailure("tedi.runtime.websocket_error", args[1]);
		} else {
			logTediRuntimeFailure("tedi.runtime.agent_error", args[0]);
		}
	}
	async onCompileDirectives(admittedRunId: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onCompileDirectives.call(
					this.memoryHost(),
					admittedRunId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async onAuditCorpus(admittedRunId?: string): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onAuditCorpus.call(this.memoryHost(), admittedRunId),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async onCompileBrainDigest(admittedRunId: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onCompileBrainDigest.call(
					this.memoryHost(),
					admittedRunId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private enqueueDailyLogPair(user: RecentTurn, assistant: RecentTurn): void {
		runtimeMemory.enqueueDailyLogPair.call(this.memoryHost(), user, assistant);
		// The queued maintenance wake can reach the custody query after the turn's pool closes.
		this.ctx.waitUntil(
			withCoreStore(
				this.env,
				() => this.maintenance.wakeDailyLogFlush(),
				undefined,
				undefined,
				"daily-log-maintenance-wake",
				true,
			),
		);
	}
	async onDailyLogFlush(
		admittedRunId?: string,
	): Promise<ArtifactsPushReceipt | null> {
		return withCoreStore(
			this.env,
			() =>
				runtimeMemory.onDailyLogFlush.call(this.memoryHost(), admittedRunId),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	/** Per-run live proxy registries; eviction fails into the run's dedup retry. */
	private activeFacetTurnTools = new Map<string, ToolSet>();
	/** How long a facet tool call waits for a reset parent to reinstall its registry. */
	private facetRegistryRebuildWaitMs?: number;
	/** Per-run conversation ids so native tool ledger rows land on the turn's conversation. */
	private activeFacetTurnConversations = new Map<string, string>();
	/** Per-run inbound sender of an email turn: the only `reply_to_email` recipient. */
	private activeEmailReplyRecipients = new Map<string, string>();
	private activeFacetTurnAuthorities = new Map<
		string,
		DelegatedTurnAuthority
	>();

	private readonly facetDispatchJournal = new FacetDispatchJournal(
		this.ctx.storage,
	);

	async enrollFacetDispatchRun(runId: string): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.enrollFacetDispatchRun.call(
					this.facetTurnsHost(),
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async reconcileFacetToolEffect(runId: string, toolCallId: string) {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.reconcileFacetToolEffect.call(
					this.facetTurnsHost(),
					runId,
					toolCallId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async executeFacetTool(
		input: Parameters<typeof runtimeFacetTurns.executeFacetTool>[0],
	): Promise<unknown> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.executeFacetTool.call(this.facetTurnsHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async facetToolApprovalDecision(
		input: Parameters<typeof runtimeFacetTurns.facetToolApprovalDecision>[0],
	): Promise<{ autoApprove: boolean; critical: boolean }> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.facetToolApprovalDecision.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	/**
	 * Append-only session store (`TediSessionRepo`, DO-SQLite `session_entries`)
	 * behind the body-neutral `TediSessionHarness` contract. The bounded recent
	 * window (`listTurns`/`appendTurn`) is now a DURABLE append-only store with
	 * deterministic idempotency (`INSERT OR IGNORE` on a per-turn id, mirroring the
	 * ledger's conflict-do-nothing — so workflow resume / mesh redelivery dedups);
	 * `readMessages` is the canonical D1 ledger. The old `state.recentTurns` array
	 * is retired. Compaction / branches extend this store behind the same port,
	 * not in callers. The recent window is read via `this.sessionRepo.listTurns()`.
	 */
	private readonly sessionRepo = new TediSessionRepo({
		storage: this.ctx.storage,
		readDurable: (sessionKey: string, limit?: number) => {
			const tediId = this.state.tediId;
			if (!tediId) return Promise.resolve({ entries: [], compaction: null });
			return readDurableLedgerState({
				env: this.env,
				tediId,
				conversationId: buildTediConversationId({
					tediRef: this.state.slug || tediId,
					sessionKey,
				}),
				sessionKey,
				limit: limit ?? 50,
			});
		},
	});
	private readonly sessionHarness = new SessionHarness(this.sessionRepo);

	// ===========================================================================
	// ChatTurnWorkflow integration
	// ===========================================================================
	//
	// The workflow no longer drives a bespoke per-round loop (`prepareChatContext` / `runLlmRound` /
	// `executeWorkflowTool` are RETIRED). The durable path now has exactly two
	// DO-side RPC callbacks:
	//   - `runFacetWorkflowTurn` — the whole turn (context assembly, the
	//     conversation-facet `chat()` loop with parent-owned tools, settlement
	//     via `commitAssistantTurn`) as one idempotent step body.
	//   - `commitAssistantTurn` — settlement, shared with the facet turn above.
	// Both MUST stay public (RPC) and idempotent (every `step.do()` body may
	// re-run across resume attempts; writes dedupe by deterministic id:
	// `{runId}:0` user append, `{runId}:2` assistant commit, `{runId}:{seq}`
	// ledger events, content-hash brain bridge).

	// Workflow step timeout can leave its original RPC alive while a retry arrives.
	private readonly facetWorkflowTurns = new KeyedFacetTurnGate();
	private readonly facetTurnAdmission = new FacetTurnAdmission();
	async runFacetWorkflowTurn(
		input: FacetWorkflowTurnInput,
	): Promise<FacetWorkflowTurnResult> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.runFacetWorkflowTurn.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async onDelegatedWorkLeaseRenewal(
		input: Parameters<typeof runtimeFacetTurns.onDelegatedWorkLeaseRenewal>[0],
		schedule?: Parameters<
			typeof runtimeFacetTurns.onDelegatedWorkLeaseRenewal
		>[1],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.onDelegatedWorkLeaseRenewal.call(
					this.facetTurnsHost(),
					input,
					schedule,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async readFacetComputerExecutions(
		input: FacetWorkflowTurnInput & { executionIds: string[] },
	): Promise<{ ready: boolean; retryAfterSeconds: number }> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.readFacetComputerExecutions.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async commitAssistantTurn(
		input: Parameters<typeof runtimeFacetTurns.commitAssistantTurn>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeFacetTurns.commitAssistantTurn.call(
					this.facetTurnsHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override async onWorkflowComplete(
		workflowName: string,
		workflowId: string,
		result?: unknown,
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.onWorkflowComplete.call(
					this.workflowHost(),
					workflowName,
					workflowId,
					result,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	override async onWorkflowError(
		workflowName: string,
		workflowId: string,
		error: string,
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.onWorkflowError.call(
					this.workflowHost(),
					workflowName,
					workflowId,
					error,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	/**
	 * Reconcile an SDK error callback or recurring lease observation against native
	 * Workflow status. Nonterminal and lookup-failure states retain all Tedix
	 * context; they never manufacture a failed run or cron-health result.
	 */
	private workflowTerminalReconciliations = new Map<string, Promise<boolean>>();
	async reconcileChatWorkflowTerminal(
		input: Parameters<typeof runtimeWorkflow.reconcileChatWorkflowTerminal>[0],
	): Promise<boolean> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.reconcileChatWorkflowTerminal.call(
					this.workflowHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	/**
	 * Tell the platform orphan sweep that a pending retry still owns this run.
	 * Fail-soft: a lost marker only leaves the existing activity window.
	 */
	private async recordWorkflowRetryOwnership(
		context: WorkflowDispatchContext,
		payload: Record<string, unknown>,
	): Promise<void> {
		try {
			await this.ensureIdentity();
			const { tediId, slug } = this.state;
			if (!tediId) return;
			const platform = await this.getPlatformClient();
			if (!platform) return;
			await platform.recordRuntimeEvent({
				id: crypto.randomUUID(),
				tediId,
				conversationId: buildTediConversationId({
					tediRef: slug || tediId,
					sessionKey: context.sessionKey,
				}),
				runId: context.runId,
				kind: "step.retry",
				payload,
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			console.warn(
				`[isolate.workflow] retry ownership marker failed run=${context.runId}`,
				{ exception: exceptionTopology(error) },
			);
		}
	}
	async markChatWorkflowStarted(
		workflowInstanceId: string,
		runId: string,
	): Promise<boolean> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.markChatWorkflowStarted.call(
					this.workflowHost(),
					workflowInstanceId,
					runId,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async reconcileChatWorkflowStart(
		input: Parameters<typeof runtimeWorkflow.reconcileChatWorkflowStart>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.reconcileChatWorkflowStart.call(
					this.workflowHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private workflowImageCleanup?: WorkflowImageCleanup;
	async cleanupChatWorkflowImages(
		input: Parameters<
			typeof runtimeWorkflowImages.cleanupChatWorkflowImages
		>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflowImages.cleanupChatWorkflowImages.call(
					this.workflowHost(),
					input,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async dispatchIndependentWorkItem(
		item: Parameters<typeof runtimeWorkflow.dispatchIndependentWorkItem>[0],
	): Promise<{
		dispatched: boolean;
		childRunId?: string;
		sessionKey?: string;
	}> {
		return withCoreStore(
			this.env,
			() =>
				runtimeWorkflow.dispatchIndependentWorkItem.call(
					this.workflowHost(),
					item,
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private admittedEffectPort<T extends object>(port: T, runId: string): T {
		return new Proxy(port, {
			get: (target, key) => {
				const value = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				if (key === "forRequest")
					return (...args: unknown[]) =>
						this.admittedEffectPort(Reflect.apply(value, target, args), runId);
				return async (...args: unknown[]) => {
					await this.runtimeAdmission()?.assertAcceptedTurn({ runId });
					return Reflect.apply(value, target, args);
				};
			},
		});
	}
	async cleanupOrphanSchedules(input?: { expectedSlugs?: string[] }): Promise<{
		doName: string;
		tediId: string;
		slug: string;
		orphaned: boolean;
		skippedReason?: "identity_missing" | "slug_mismatch";
		cancelledScheduleIds: string[];
		failedScheduleIds: string[];
		remainingScheduleIds: string[];
	}> {
		return withCoreStore(
			this.env,
			() => cleanupOrphanSchedules(this.cronHost(), input),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onEditableCronWake(wake: EditableCronWake): Promise<void> {
		await onEditableCronWake(this.cronHost(), wake);
	}

	async onCronFire(
		payload: CronFirePayload,
		row?: CronFireRow,
	): Promise<CronFireOutcome> {
		return withCoreStore(
			this.env,
			() => onCronFire(this.cronHost(), payload, row),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onBridgeTurn(payload: BridgeTurnInput): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onBridgeTurn.call(this.memoryHost(), payload),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onLearningTrace(job: LearningTraceJob): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onLearningTrace.call(this.memoryHost(), job),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async onLedgerMirror(
		payload: Parameters<typeof runtimeParentTurns.onLedgerMirror>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() =>
				runtimeParentTurns.onLedgerMirror.call(this.parentTurnsHost(), payload),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async onCompactSession(
		payload: Parameters<typeof runtimeMemory.onCompactSession>[0],
	): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeMemory.onCompactSession.call(this.memoryHost(), payload),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async redriveLedgerOutbox(): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeParentTurns.redriveLedgerOutbox.call(this.parentTurnsHost()),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async onEmail(email: AgentEmail): Promise<void> {
		return withCoreStore(
			this.env,
			() => runtimeChannels.onEmail.call(this.channelsHost(), email),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private sessionObjectivePilotInstanceId?: string;

	override async onRequest(request: Request): Promise<Response> {
		return withCoreStore(
			this.env,
			async () => {
				const { handleRuntimeRequest } =
					await import("./runtime-request-handler");
				return handleRuntimeRequest(this.requestHost(), request);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
}

// Cloudflare's storage-reset error names no object; see storage-reset-log.ts.
logStorageResetsAtEntries(AgentTediDO, "AgentTediDO", (tedi) => ({
	tediId: tedi.state.tediId,
	slug: tedi.state.slug,
}));
