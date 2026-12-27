import type { BillingReadPosition } from "@tedix/api-contract/utils/billing-read-counts";
import {
	countAgentBillingReads,
	countChatBillingReads,
} from "./billing-read-counts";
import { AgentTediDOLifecycle } from "./do-lifecycle";
import { recoverParentFiber, scheduleStartupRecovery } from "./do-recovery";
import { createTurnSessionRepo } from "./do-turn-session";
import { guardTurnEffectPort } from "./admitted-turn-effect-port";
import { runtimeCognitiveStores } from "./runtime-cognitive-stores";
import {
	catalogWorkspaceGuestTools,
	guestTurnHost,
	manageWorkspaceCloudBrowser,
	runtimeGuestTurns,
	runWorkspaceGuestTool,
} from "./runtime-guest-turns";
import { facetTurnsHost, parentTurnsHost } from "./runtime-hosts-turns";
import {
	repositoryHost,
	toolAuthorityHost,
	workstationHost,
} from "./runtime-hosts-tools";
import { channelsHost, requestHost } from "./runtime-hosts-ingress";
import { memoryHost, traceHost } from "./runtime-hosts-memory";
import { cronHost, workflowHost } from "./runtime-hosts-workflow";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { dailyLogHasWork } from "./runtime-memory-daily-log";
import { PageToolBroker } from "@tedix/chat-transport/page-tool-broker";
import {
	type GuestBrowserTakeoverInput,
	type GuestBrowserViewer,
	type GuestToolCatalogInput,
	type GuestToolRunInput,
	type GuestTurnLearnInput,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { WorkspaceCloudBrowserAction } from "@tedix/api-contract/schemas/workspace-chat-actions";
import type { RuntimeChannelsHost } from "./runtime-channels-host";
import { type RuntimeCronHost } from "./runtime-cron";
import { type RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { type RuntimeMemoryHost } from "./runtime-memory";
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
import { type RuntimeParentTurnsHost } from "./runtime-parent-turns";
import { type RuntimeRepositoryHost } from "./runtime-repository";
import type { RuntimeRequestHost } from "./runtime-request-host";
import { type RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import type { RuntimeTraceHost } from "./runtime-trace-host";
import { type RuntimeWorkflowHost } from "./runtime-workflow-host";
import type { RuntimeWorkstationHost } from "./runtime-workstation-host";
import { ActionReceiptJournal } from "./action-receipts";
import { FacetDispatchJournal } from "./facet-dispatch-journal";
import { InertRuntimeDO, requiresInertReceiver } from "./inert-runtime-do";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import { WorkflowImageCleanup } from "./workflow-image-cleanup";
import { validateRuntimeStateChange } from "./runtime-state-validation";
import { refuseOtherOwner } from "./stored-owner";
import { NativeAcpChannel } from "./acp-channel";
import {
	type MaintenancePayload,
	ParentMaintenanceServices,
} from "./pi-parent-maintenance";
import { PiTelegram } from "./pi-telegram";
import { RuntimeConfigCache } from "./runtime-config-cache";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { type CompiledDirective } from "@tedix/context-core/compiler";
import { type RetrievableSkill } from "@tedix/context-core/skill-retrieval-types";
import { SessionHarness } from "@tedix/tedi-session/session-harness";
import type {
	Connection,
	ConnectionContext,
	FiberRecoveryContext,
	FiberRecoveryResult,
} from "agents";
import { type ToolSet } from "ai";
import { DoDedupStore } from "./brain-bridge-do";
import type { DoBrainDigestStore } from "./brain-digest-store-do";
import type { BrainDigest } from "./brain/brain-digest-types";
import type { HttpPlatformClient } from "./brain/platform-client";
import { DoBrowserBudgetStore } from "./browser-budget-store-do";
import { createTediBrowser, type TediBrowserSession } from "./browser-session";
import { persistentBrowserEgress } from "./browser-egress-policy";
import { ChatStreamHub } from "./chat-stream-hub";
import { POPPY_TURN_MAX_ATTEMPTS, PoppyRuntime } from "./poppy-runtime";
import {
	K2DerivedRuntimeEventPublisher,
	type K2StreamBinding,
} from "./k2-derived-events";
import { ConversationFacet } from "./conversation-facet";
import type { DoCrystallizationStateStore } from "./crystallization-store-do";
import { type DelegatedTurnAuthority } from "./delegation-authority";
import type { DoDirectiveStore } from "./directive-store-do";
import { ComputerCodeRouting } from "./computer-codemode-routing";
import {
	type ComputerWorkspaceScope,
	OPERATOR_COMPUTER_SCOPE,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import { KeyedFacetTurnGate } from "./facet-turn-gate";
import { FacetTurnAdmission } from "./facet-turn-admission";
import { FacetWakeGate } from "./facet-wake-gate";
import { ArtifactContributionReceipts } from "./artifact-contribution-receipts";
import { buildRunId } from "./ledger-turn-identity";
import { LedgerSequence } from "@tedix/mcp-client-core/ledger-sequence";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { NativeToolLedger } from "./native-tool-ledger";
import { RuntimeEventOutbox } from "./runtime-event-outbox";
import { LEDGER_OUTBOX_REDRIVE_SECONDS } from "./runtime-event-outbox-queue";
import { readRuntimeLegacyShapes } from "./request-admin-legacy-shapes";
import type { DoRationaleStateStore } from "./rationale-store-do";
import {
	DoSkillGuidanceStore,
	SkillGuidanceTurnGate,
} from "./skill-guidance-store-do";
import { DoSkillRetrievalCorpusStore } from "./skill-retrieval-corpus-store-do";
import type { DoWorkItemPromotionStore } from "./work-item-promotion-store-do";
import { logStorageResetsAtEntries } from "./storage-reset-log";
import {
	readSessionStore,
	type SessionStoreState,
} from "./session-store-census";
import {
	readStoreInventory,
	type StoreInventory,
} from "./workspace-store-census";
import {
	type WithheldBillingCounts,
	type WithholdBillingInput,
	withholdBillingFigures,
} from "./request-withhold-billing";
import {
	type SessionStoreUpgrade,
	upgradeSessionStore,
} from "./session-store-upgrade";

export class AgentTediDO extends AgentTediDOLifecycle {
	protected parentTurnsHost(): RuntimeParentTurnsHost {
		return parentTurnsHost(this);
	}
	protected toolAuthorityHost(): RuntimeToolAuthorityHost {
		return toolAuthorityHost(this);
	}
	protected workstationHost(): RuntimeWorkstationHost {
		return workstationHost(this);
	}
	protected channelsHost(): RuntimeChannelsHost {
		return channelsHost(this);
	}

	protected repositoryHost(): RuntimeRepositoryHost {
		return repositoryHost(this);
	}

	protected facetTurnsHost(): RuntimeFacetTurnsHost {
		return facetTurnsHost(this);
	}

	protected traceHost(): RuntimeTraceHost {
		return traceHost(this);
	}

	protected workflowHost(): RuntimeWorkflowHost {
		return workflowHost(this);
	}

	protected memoryHost(): RuntimeMemoryHost {
		return memoryHost(this);
	}

	protected cronHost(): RuntimeCronHost {
		return cronHost(this);
	}

	private readonly poppy = new PoppyRuntime({
		storage: this.ctx.storage,
		organizationId: () => this.state.orgId,
		queue: (conversationId) =>
			this.queue(
				"onPoppyDrain",
				{ conversationId },
				{ retry: { maxAttempts: POPPY_TURN_MAX_ATTEMPTS } },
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
	/** Operator RPC; see `session-store-upgrade.ts`. */
	upgradeSessionStore(): SessionStoreUpgrade {
		return upgradeSessionStore(this.ctx.storage);
	}
	/** Operator RPC; see `request-withhold-billing.ts`. */
	withholdBillingFigures(
		input: WithholdBillingInput,
	): Promise<WithheldBillingCounts | { unfinished: true }> {
		return withholdBillingFigures(this.requestHost(), input);
	}
	/** Operator RPCs; see `billing-read-counts.ts`. */
	billingReadCounts(from?: BillingReadPosition) {
		return countAgentBillingReads(this.ctx, from);
	}
	chatBillingReadCounts(
		conversationId: string,
		from?: BillingReadPosition,
		withhold?: boolean,
	) {
		return countChatBillingReads(this, conversationId, from, withhold);
	}
	/** Read-only operator RPC; see `workspace-store-census.ts`. */
	readStoreInventory(): Promise<StoreInventory> {
		return readStoreInventory({
			ctx: this.ctx,
			listSchedules: () => this.listSchedules(),
		});
	}
	/** Read-only operator RPC; see `session-store-census.ts`. */
	async readSessionStore(includeShapes = false): Promise<SessionStoreState> {
		const store = readSessionStore(this.ctx.storage);
		if (includeShapes)
			store.shapes = await readRuntimeLegacyShapes({
				ctx: this.ctx,
				state: this.state,
				listSchedules: () => this.listSchedules(),
			});
		return store;
	}
	private requestHost(): RuntimeRequestHost {
		return requestHost(this);
	}

	private nativeTelegramInstance: PiTelegram | null = null;
	private nativeTelegramConfigKey: string | null = null;
	protected readonly maintenance = new ParentMaintenanceServices({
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
		new FacetWakeGate(() => this.facetTurnAdmission.activeCount).install(this);
	}
	override async onStart(): Promise<void> {
		// A cold RPC can start the lifecycle from inside its own scope. The start-up
		// gate holds back every event of that scope's database client, so a read on
		// it waits until Cloudflare resets the object after 30 s. Open a new client.
		await withCoreStore(
			this.env,
			() => this.ensureIdentity(),
			(promise) => this.ctx.waitUntil(promise),
			undefined,
			"tedi_start",
			true,
		);
		scheduleStartupRecovery(this.env, {
			waitUntil: (promise) => this.ctx.waitUntil(promise),
			ensureMaintenance: () => this.maintenance.ensure(),
			ensureLedgerRedrive: () => this.eventOutbox.ensureRedrive(),
			nativeTelegram: () => this.nativeTelegram(),
			recoverPoppy: () => this.poppy.recover(),
		});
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
			() =>
				recoverParentFiber(ctx, {
					reconcileWorkstation: (input) =>
						this.reconcileWorkstationUntilSettled(input, {
							checkpoint: () => undefined,
						}),
					recoverOtherFiber: async () => {
						const telegram = await this.nativeTelegram();
						return (
							(await telegram?.onFiberRecovered(ctx)) ??
							(await super.onFiberRecovered(ctx)) ??
							undefined
						);
					},
				}),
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
	private mcpRuntimeInit: Promise<AgentMcpRuntime> | null = null;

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
	protected computerWorkspace(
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
	private cronReconcileRetryAt = 0;
	private cronReconcileQueue: Promise<void> = Promise.resolve();

	private guestTurnHost() {
		return guestTurnHost(this);
	}
	async guestProfile(
		input: Parameters<typeof runtimeGuestTurns.guestProfile>[0],
	) {
		return runtimeGuestTurns.guestProfile.call(this.guestTurnHost(), input);
	}
	async guestToolCatalog(input: GuestToolCatalogInput) {
		return catalogWorkspaceGuestTools(this, input);
	}
	async guestToolRun(input: GuestToolRunInput, viewer?: GuestBrowserViewer) {
		return runWorkspaceGuestTool(this, input, viewer);
	}
	async workspaceCloudBrowser(
		scope: GuestTurnScope,
		command: WorkspaceCloudBrowserAction["command"],
	) {
		return manageWorkspaceCloudBrowser(this, scope, command);
	}
	async guestBrowserTakeover(input: GuestBrowserTakeoverInput) {
		return runtimeGuestTurns.guestBrowserTakeover.call(
			this.guestTurnHost(),
			input,
		);
	}
	async guestTurnLearn(input: GuestTurnLearnInput) {
		return runtimeGuestTurns.guestTurnLearn.call(this.guestTurnHost(), input);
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

	private readonly sessionRepo = createTurnSessionRepo(
		this.ctx.storage,
		this.env,
		() => this.state,
	);
	private readonly sessionHarness = new SessionHarness(this.sessionRepo);

	// Workflow step timeout can leave its original RPC alive while a retry arrives.
	private readonly facetWorkflowTurns = new KeyedFacetTurnGate();
	private readonly facetTurnAdmission = new FacetTurnAdmission();

	private workflowTerminalReconciliations = new Map<string, Promise<boolean>>();
	private workflowImageCleanup?: WorkflowImageCleanup;
	private admittedEffectPort<T extends object>(port: T, runId: string): T {
		return guardTurnEffectPort(port, () =>
			this.runtimeAdmission()?.assertAcceptedTurn({ runId }),
		);
	}

	override async fetch(request: Request): Promise<Response> {
		return refuseOtherOwner(this.state, request) ?? super.fetch(request);
	}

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
