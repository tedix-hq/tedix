import {
	PiApplicationSession,
	entrySessionMessage,
} from "./pi-session-messages";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { findRuntimeAdmissionIdentity } from "@tedix/db/queries/durable-sqlite/runtime-admission";
import { openRuntimeAdmissionStore } from "@tedix/db/runtime-admission-store/store";
import {
	privateInferenceOriginGuard,
	inferenceOriginHash,
	type NativeRootProof,
} from "./runtime-inference-origin";
import { logTediPiReport, logTediRuntimeFailure } from "./runtime-failure-log";
import { createPiTelemetry } from "./pi-telemetry";
import type { ConfiguredConversationTurn } from "./conversation-facet";
import { workflowImageUri } from "./workflow-image-handoff";
import { type FinalReportStop, finalReportPrompt } from "./facet-turn-stop";
import {
	RuntimeAdmissionDO,
	readStoredRuntimeAdmission,
	type FacetAdmissionCustody,
} from "./runtime-admission-do";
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
import { projectPiRecovery } from "./pi-recovery-diagnostic";
import { TediRuntimeRecoveryQuerySchema } from "@tedix/api-contract/schemas/tedi";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
/**
 * Native Pi/Agents base. No Think cognition, no AI SDK loop.
 * Application subclasses register native extensions and a governed Models bridge.
 * Deliberately does not pretend Think's beforeStep/TurnConfig hooks are Pi hooks.
 */
import { Agent } from "agents";
import {} from "./pi-parent-services";
import {
	Sessions,
	type SessionMessage,
	type SessionMessagePart,
} from "agents/sessions";
import { PiHarness } from "agents/harness/pi";
import {
	Harness,
	ROOT_CONVERSATION_ID,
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

/** The accepted run identity row from runtime admission storage, if recorded. */
function admissionIdentity(
	storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
	runId: string,
): { record: string; input: string } | undefined {
	return findRuntimeAdmissionIdentity(
		openRuntimeAdmissionStore(storage),
		runId,
	);
}

function admissionJson(value: unknown): string | undefined {
	return JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
				)
			: item,
	);
}

/** Read-only old Sessions are used solely for idempotent passive migration. */
export abstract class PiAgent<Env extends Cloudflare.Env, State> extends Agent<
	Env,
	State
> {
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
						"Facet lifecycle dispatch denied by original admission",
					);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	protected facetAdmissionClassName(): string | null {
		return null;
	}
	protected async facetAdmissionCustody(
		runId: string,
		sessionKey: string,
	): Promise<FacetAdmissionResponse> {
		const { AgentTediDO } = await import("./do");
		const parent = (await this.parentAgent(AgentTediDO)) as unknown as {
			getFacetAdmissionCustody(input: {
				className: string;
				name: string;
				objectId: string;
				runId: string;
				sessionKey: string;
			}): Promise<FacetAdmissionResponse>;
		};
		const name = this.ctx.storage.kv.get<unknown>("cf_agents_facet_name");
		if (typeof name !== "string" || !name)
			throw new Error("Facet admission has no stored registered identity");
		return parent.getFacetAdmissionCustody({
			className: this.facetAdmissionClassName()!,
			name,
			objectId: this.ctx.id.toString(),
			runId,
			sessionKey,
		});
	}
	private deferFacetPiStartup(): boolean {
		if (this.facetAdmissionClassName() === null) return false;
		const admission = readStoredRuntimeAdmission(
			this.ctx.storage,
			this.ctx.id.toString(),
		);
		if (!admission) return this.isNewEmptyFacet();
		const binding = this.ctx.storage.kv.get<{ operationId: string }>(
			"pi-admitted-operation:v1",
		);
		if (!binding) return false;
		const claim = new RuntimeAdmissionDO(
			this.ctx.storage,
			admission.owner,
		).gate.claim(binding.operationId);
		if (claim?.status !== "completed") return false;
		for (const { name } of this.ctx.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type='table'",
			)
			.toArray()) {
			if (
				name === "pi_tasks" &&
				this.ctx.storage.sql
					.exec<{ n: number }>(
						"SELECT COUNT(*) AS n FROM pi_tasks WHERE status!='terminal'",
					)
					.toArray()[0]!.n
			)
				return false;
			if (
				name === "pi_submissions" &&
				this.ctx.storage.sql
					.exec<{ n: number }>(
						"SELECT COUNT(*) AS n FROM pi_submissions WHERE status NOT IN ('done','unanswered')",
					)
					.toArray()[0]!.n
			)
				return false;
		}
		return true;
	}
	private isNewEmptyFacet(): boolean {
		const tables = this.ctx.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type='table'",
			)
			.toArray();
		for (const { name } of tables)
			if (
				name === "cf_agents_session_messages" ||
				name === "cf_agents_session_config" ||
				/^pi_(entries|conversations|tasks|submissions)$/.test(name)
			) {
				if (
					this.ctx.storage.sql
						.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name}`)
						.toArray()[0]!.n > 0
				)
					return false;
			}
		for (const [key] of this.ctx.storage.kv.list())
			if (
				key === "pi-facet-pending-submission" ||
				key === "facet-pending-submission" ||
				key.startsWith("think-accounting:") ||
				key.startsWith("pi-accounting:")
			)
				return false;
		return true;
	}
	private admissionAdapter?: RuntimeAdmissionDO;
	private admissionCustody?: FacetAdmissionCustody;
	private admissionRun?: {
		runId: string;
		operationId: string;
		sessionKey: string;
		parentGeneration: number;
		principalId: string;
	};
	/** Local wire authority only. Parent custody remains an awaited pre-dispatch check. */
	protected facetBeforeDispatch(): () => void {
		// Catalog selection also constructs adapters before a turn has been admitted.
		// Such an adapter may describe a model, but its wire must still refuse.
		try {
			return this.captureFacetBeforeDispatch();
		} catch (error) {
			return () => {
				throw error;
			};
		}
	}
	protected normalizedFacetWireConfiguration(
		configuration: Record<string, unknown>,
	): Record<string, unknown> {
		return configuration;
	}
	private inferenceRoot: NativeRootProof | undefined;
	private captureFacetBeforeDispatch(): () => void {
		const storage = this.ctx.storage,
			objectId = this.ctx.id.toString();
		const selected = readStoredRuntimeAdmission(storage, objectId);
		const journal = storage.kv.get<{
			runId: string;
			operationId: string;
			sessionKey: string;
		}>("pi-admitted-operation:v1");
		const journalPin = admissionJson(journal);
		const markers = () =>
			admissionJson([
				storage.kv.get("cf_agents_is_facet"),
				storage.kv.get("cf_agents_facet_name"),
				storage.kv.get("cf_agents_parent_path"),
				this.name,
			]);
		const markerPin = markers();
		if (selected || this.inferenceRoot) {
			const custody = this.admissionCustody;
			if (
				!custody ||
				custody.objectId !== objectId ||
				storage.kv.get("cf_agents_is_facet") !== true ||
				storage.kv.get("cf_agents_facet_name") !== custody.facetName ||
				admissionJson(storage.kv.get("cf_agents_parent_path")) !==
					admissionJson(custody.parentPath) ||
				this.name !== custody.facetName ||
				this.lifecycle.name !== custody.identityName
			)
				throw new Error("Facet wire lacks verified local facet custody");
		}
		const adapter = selected
			? new RuntimeAdmissionDO(storage, selected.owner)
			: null;
		if (
			adapter &&
			(!journal ||
				!journal.runId ||
				!journal.operationId ||
				!journal.sessionKey)
		)
			throw new Error("Facet wire has no original operation journal");
		const bindingPin = admissionJson(this.admissionRun);
		const accepted = adapter?.assertAcceptedTurnSync({
			runId: journal!.operationId,
		});
		const sourceRow = accepted
			? admissionIdentity(storage, accepted.runId)
			: null;
		const source = sourceRow
			? (JSON.parse(sourceRow.input) as {
					parentRunId: string;
					parentGeneration: number;
					durableSubmissionId: string;
					configuration: Record<string, unknown>;
				})
			: null;
		if (
			accepted &&
			(!this.admissionRun ||
				this.admissionRun.operationId !== accepted.runId ||
				this.admissionRun.principalId !== accepted.principalId ||
				this.admissionRun.sessionKey !== accepted.sessionKey ||
				!source ||
				source.parentGeneration !== this.admissionRun.parentGeneration ||
				source.parentRunId !== this.admissionRun.runId ||
				source.parentRunId !== journal!.runId ||
				source.durableSubmissionId !== journal!.operationId ||
				accepted.sessionKey !== journal!.sessionKey ||
				!Number.isSafeInteger(source.parentGeneration) ||
				source.parentGeneration < 1 ||
				!source.configuration ||
				source.configuration.runId !== journal!.runId ||
				source.configuration.sessionKey !== journal!.sessionKey)
		)
			throw new Error("Facet wire original input and journal disagree");
		// Configuration defaults are normalized by the owning facet. Pin their actual
		// configured representation, while the accepted full input retains its original hash.
		if (
			source &&
			this.facetAdmissionClassName() === "SynthesisSessionFacet" &&
			!Object.hasOwn(source.configuration, "modelRef")
		)
			throw new Error("Synthesis wire original input has no model pin");
		const normalized = source
			? this.normalizedFacetWireConfiguration(source.configuration)
			: null;
		const keys = new Set([
			...Object.keys(normalized ?? {}),
			"runId",
			"sessionKey",
			"aigMetadata",
			"system",
			"modelRef",
			"observerModelRef",
			"observerDeployment",
			"adaptiveRouting",
			"generation",
			"maxOutputTokens",
			"reasoning",
			"maxSteps",
			"stableSystemPrefix",
			"promptCacheKey",
			"toolDescriptors",
			"turnMetadata",
		]);
		const configuration = (state: unknown) => {
			if (!state || typeof state !== "object" || Array.isArray(state))
				throw new Error("Facet wire configuration missing");
			const value = state as Record<string, unknown>;
			return admissionJson(
				Object.fromEntries([...keys].map((key) => [key, value[key]])),
			);
		};
		const configPin = configuration(this.state);
		if (
			normalized &&
			Object.entries(normalized).some(
				([key, value]) =>
					admissionJson((this.state as Record<string, unknown>)[key]) !==
					admissionJson(value),
			)
		)
			throw new Error("Facet wire state differs from accepted configuration");
		const rootPin = admissionJson(this.inferenceRoot);
		const recheck = () => {
			if (admissionJson(this.inferenceRoot) !== rootPin)
				throw new Error("Facet wire original root assertion changed");
			const current = readStoredRuntimeAdmission(storage, objectId);
			if (Boolean(current) !== Boolean(selected))
				throw new Error("Facet wire admission selection changed");
			if (
				markers() !== markerPin ||
				admissionJson(this.admissionRun) !== bindingPin ||
				admissionJson(storage.kv.get("pi-admitted-operation:v1")) !== journalPin
			)
				throw new Error("Facet wire original custody changed");
			const persisted = storage.sql
				.exec<{ state: string }>(
					"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
				)
				.toArray()[0];
			if (
				configuration(this.state) !== configPin ||
				!persisted ||
				configuration(JSON.parse(persisted.state)) !== configPin
			)
				throw new Error("Facet wire configuration changed");
			if (accepted && current) {
				if (
					admissionJson(current.owner) !== admissionJson(accepted.owner) ||
					storage.kv.get("cf_agents_is_facet") !== true
				)
					throw new Error("Facet wire owner changed");
				const state = this.state as {
					aigMetadata?: { orgId?: string; tediId?: string };
					runId?: string;
					sessionKey?: string;
				};
				if (
					state.aigMetadata?.orgId !== accepted.owner.orgId ||
					state.aigMetadata?.tediId !== accepted.owner.tediId ||
					state.runId !== source!.parentRunId ||
					state.sessionKey !== accepted.sessionKey
				)
					throw new Error("Facet wire tenant or run changed");
				adapter!.assertAcceptedTurnSync({
					runId: accepted.runId,
					expected: accepted,
				});
			}
		};
		const root = this.inferenceRoot;
		// Test/non-parent hosts without original root evidence remain uncaptured, not fabricated.
		if (!root) return recheck;
		const metadata = (
			this.state as {
				aigMetadata?: { orgId?: unknown; tediId?: unknown } | null;
			}
		).aigMetadata;
		if (
			metadata &&
			(metadata.orgId !== root.owner.orgId ||
				metadata.tediId !== root.owner.tediId)
		)
			throw new Error("Facet configured tenant differs from original root");
		const facetName = storage.kv.get<string>("cf_agents_facet_name");
		const parentPath = storage.kv.get<
			Array<{ className: string; name: string }>
		>("cf_agents_parent_path");
		if (
			!facetName ||
			!Array.isArray(parentPath) ||
			!this.facetAdmissionClassName()
		)
			throw new Error("Facet origin lacks native path");
		const selectedOrigin = {
			generation: accepted?.generation ?? 0,
			owner: { orgId: root.owner.orgId, tediId: root.owner.tediId, objectId },
			className: this.facetAdmissionClassName()!,
			identityName: this.lifecycle.name,
			facetName,
			path: [
				...parentPath,
				{ className: this.facetAdmissionClassName()!, name: facetName },
			],
		};
		if (accepted) {
			if (!root.accepted || !source)
				throw new Error("Facet accepted origin lacks original root claim");
			return privateInferenceOriginGuard(
				{
					kind: "accepted_native",
					root: { ...root, accepted: root.accepted },
					selected: { ...selectedOrigin, accepted },
					operation: {
						parentRunId: source.parentRunId,
						operationId: accepted.runId,
						sessionKey: accepted.sessionKey,
						parentGeneration: source.parentGeneration,
					},
					configurationHash: inferenceOriginHash(normalized),
				},
				recheck,
				sourceRow!.input,
			);
		}
		if (root.accepted)
			throw new Error("Unselected facet cannot assert accepted root");
		return privateInferenceOriginGuard(
			{
				kind: "unselected_native",
				root,
				selected: selectedOrigin,
				configurationHash: inferenceOriginHash(configuration(this.state)),
			},
			recheck,
		);
	}
	protected async prepareFacetRuntimeAdmission(input: {
		runId: string;
		sessionKey: string;
		configuration: unknown;
	}): Promise<boolean> {
		if (this.facetAdmissionClassName() === null) return false;
		const response = await this.facetAdmissionCustody(
			input.runId,
			input.sessionKey,
		);
		this.inferenceRoot = response.root
			? structuredClone(response.root)
			: undefined;
		if (response?.enabled === false) {
			if (response.root && !response.custody)
				throw new Error("Unselected facet lacks native custody");
			this.admissionCustody = response.custody
				? structuredClone(response.custody)
				: undefined;
			if (readStoredRuntimeAdmission(this.ctx.storage, this.ctx.id.toString()))
				throw new Error("Admitted facet cannot revert to unselected rollout");
			return false;
		}
		if (
			!response ||
			response.enabled !== true ||
			response.owner.objectId !== this.ctx.id.toString() ||
			!Number.isSafeInteger(response.parentGeneration) ||
			response.parentGeneration < 1 ||
			typeof response.principalId !== "string" ||
			!response.principalId
		)
			throw new Error("Facet admission custody invalid");
		const configurationOwner = input.configuration as {
			aigMetadata?: { tediId?: string; orgId?: string };
		};
		if (
			configurationOwner.aigMetadata?.tediId !== response.owner.tediId ||
			configurationOwner.aigMetadata?.orgId !== response.owner.orgId
		)
			throw new Error("Facet configuration tenant changed");
		if (!input.runId || !input.sessionKey)
			throw new Error("Facet configuration has no accepted run/session");
		const adapter = new RuntimeAdmissionDO(
			this.ctx.storage,
			response.owner,
			response.custody,
		);
		if (!adapter.read()) {
			if (!this.isNewEmptyFacet())
				throw new Error(
					"Existing facet requires explicit state cutover before activation",
				);
			const cfg = input.configuration as {
				aigMetadata?: { tediId?: string; orgId?: string };
			};
			if (
				cfg.aigMetadata?.tediId !== response.owner.tediId ||
				cfg.aigMetadata?.orgId !== response.owner.orgId
			)
				throw new Error("Facet configuration tenant changed");
			this.setState({ ...this.state, ...(input.configuration as object) });
			adapter.gate.initialize({
				operationId: "native-empty-facet-bootstrap",
				state: "active",
				evidence: await adapter.prepareEvidence("initialize"),
			});
		}
		if (adapter.read()?.state !== "active")
			throw new Error("Facet admission inactive");
		const previous = this.ctx.storage.kv.get<{ operationId: string }>(
			"pi-admitted-operation:v1",
		);
		if (previous) {
			const claim = adapter.gate.claim(previous.operationId);
			if (!claim) throw new Error("Facet operation custody missing");
			if (claim.status !== "completed") {
				const record = admissionIdentity(
					this.ctx.storage,
					previous.operationId,
				);
				if (
					!record ||
					admissionJson(JSON.parse(record.input).configuration) !==
						admissionJson(input.configuration)
				)
					throw new Error("Unresolved facet configuration cannot change");
			}
		}
		this.admissionCustody = structuredClone(response.custody);
		this.admissionAdapter = adapter;
		this.admissionRun = {
			runId: input.runId,
			operationId:
				this.ctx.storage.kv.get<{ operationId: string }>(
					"pi-admitted-operation:v1",
				)?.operationId ?? input.runId,
			sessionKey: input.sessionKey,
			parentGeneration: response.parentGeneration,
			principalId: response.principalId,
		};
		return true;
	}
	protected async acceptFacetRuntimeTurn(input: {
		runId: string;
		sessionKey: string;
		configuration: unknown;
		input: unknown;
		operationId: string;
	}): Promise<boolean> {
		const storedAdmission = readStoredRuntimeAdmission(
			this.ctx.storage,
			this.ctx.id.toString(),
		);
		const prior = this.ctx.storage.kv.get<{
			runId: string;
			operationId: string;
		}>("pi-admitted-operation:v1");
		if (storedAdmission && prior && prior.operationId !== input.operationId) {
			const old = new RuntimeAdmissionDO(
				this.ctx.storage,
				storedAdmission.owner,
			).gate.claim(prior.operationId);
			if (!old || old.status !== "completed")
				throw new Error("Prior facet operation remains unresolved");
		}
		if (!(await this.prepareFacetRuntimeAdmission(input))) return false;
		const adapter = this.admissionAdapter!,
			binding = this.admissionRun!;
		const admitted = await adapter.beginAcceptedTurn({
			runId: input.operationId,
			sessionKey: input.sessionKey,
			principalId: binding.principalId,
			input: JSON.parse(
				JSON.stringify({
					parentGeneration: binding.parentGeneration,
					parentRunId: input.runId,
					durableSubmissionId: input.operationId,
					configuration: input.configuration,
					turn: input.input,
				}),
			),
			expectedGeneration: adapter.read()!.generation,
		});
		this.admissionRun!.operationId = input.operationId;
		this.ctx.storage.kv.put("pi-admitted-operation:v1", {
			runId: input.runId,
			operationId: input.operationId,
			sessionKey: input.sessionKey,
		});
		if (admitted.claim.status !== "completed")
			await this.assertFacetRuntimeDispatch();
		return true;
	}
	protected async assertFacetRuntimeDispatch(): Promise<void> {
		if (this.facetAdmissionClassName() === null) return;
		const state = this.state as {
			runId?: string | null;
			sessionKey?: string | null;
		};
		const saved = this.ctx.storage.kv.get<{
			runId: string;
			operationId: string;
			sessionKey: string;
		}>("pi-admitted-operation:v1");
		const runId = this.admissionRun?.runId ?? saved?.runId ?? state.runId,
			sessionKey =
				this.admissionRun?.sessionKey ?? saved?.sessionKey ?? state.sessionKey;
		const initialResponse = await this.facetAdmissionCustody(
			runId ?? "",
			sessionKey ?? "",
		);
		if (initialResponse?.enabled === false) {
			if (readStoredRuntimeAdmission(this.ctx.storage, this.ctx.id.toString()))
				throw new Error("Admitted facet cannot revert to unselected rollout");
			if (initialResponse.root && !initialResponse.custody)
				throw new Error("Unselected facet lacks native custody");
			if (
				this.inferenceRoot &&
				admissionJson(initialResponse.root) !==
					admissionJson(this.inferenceRoot)
			)
				throw new Error("Facet original root custody changed");
			// Cold recovery must recapture the parent's proof before selecting a wire adapter.
			this.inferenceRoot = initialResponse.root
				? structuredClone(initialResponse.root)
				: undefined;
			this.admissionCustody = initialResponse.custody
				? structuredClone(initialResponse.custody)
				: undefined;
			return;
		}
		if (!runId || !sessionKey)
			throw new Error("Facet runtime dispatch has no accepted run/session");
		if (!this.admissionAdapter)
			await this.prepareFacetRuntimeAdmission({
				runId,
				sessionKey,
				configuration: saved?.operationId
					? JSON.parse(
							admissionIdentity(this.ctx.storage, saved.operationId)?.input ??
								"null",
						)?.configuration
					: this.state,
			});
		if (!this.admissionAdapter) return;
		const response = await this.facetAdmissionCustody(runId, sessionKey);
		if (!response || response.enabled !== true)
			throw new Error("Admitted facet lost parent custody");
		if (admissionJson(response.root) !== admissionJson(this.inferenceRoot))
			throw new Error("Facet original root custody changed");
		const operationId = this.admissionRun?.operationId ?? saved?.operationId;
		if (!operationId) throw new Error("Facet native operation custody missing");
		await this.admissionAdapter.assertAcceptedTurn({
			runId: operationId,
			sessionKey,
			principalId: response.principalId,
		});
		const accepted =
			await this.admissionAdapter.lookupAcceptedTurn(operationId);
		const raw = admissionIdentity(this.ctx.storage, operationId);
		const persisted = raw
			? (JSON.parse(raw.input) as {
					parentGeneration?: number;
					parentRunId?: string;
				})
			: null;
		if (
			!persisted ||
			persisted.parentGeneration !== response.parentGeneration ||
			persisted.parentRunId !== runId ||
			accepted.owner.tediId !== response.owner.tediId ||
			accepted.owner.orgId !== response.owner.orgId
		)
			throw new Error("Facet parent generation or owner changed");
		this.admissionCustody = structuredClone(response.custody);
	}
	protected facetReceiptOperation(): string | undefined {
		return (
			this.admissionRun?.operationId ??
			this.ctx.storage.kv.get<{ operationId: string }>(
				"pi-admitted-operation:v1",
			)?.operationId
		);
	}
	protected async assertFacetOriginalReceipt(
		runId: string,
		originalOperationId?: string,
	): Promise<void> {
		if (this.facetAdmissionClassName() === null) return;
		if (!this.admissionAdapter) {
			const stored = readStoredRuntimeAdmission(
				this.ctx.storage,
				this.ctx.id.toString(),
			);
			if (!stored) return;
			throw new Error("Original facet receipt custody unavailable");
		}
		const saved = this.ctx.storage.kv.get<{
			runId: string;
			operationId: string;
		}>("pi-admitted-operation:v1");
		const operationId =
			originalOperationId ??
			(saved?.runId === runId ? saved.operationId : runId);
		await this.admissionAdapter.assertOriginalClaim({ runId: operationId });
	}
	protected async completeFacetRuntimeTurn(
		runId: string,
		sourceId: string,
		receipt: unknown,
	): Promise<void> {
		if (!this.admissionAdapter) return;
		const accepted = await this.admissionAdapter.lookupAcceptedTurn(sourceId);
		await this.admissionAdapter.recordTerminalReceipt(sourceId, {
			sourceId,
			receipt,
		});
		const claim = {
			turnId: sourceId,
			requestHash: accepted.requestHash,
			generation: accepted.generation,
			submissionId: sourceId,
		};
		this.admissionAdapter.gate.completeTurn({
			...claim,
			evidence: await this.admissionAdapter.prepareEvidence("complete", claim),
		});
	}

	get messages(): SessionMessage[] {
		return this.messageCache;
	}
	protected get appProjection(): PiApplicationProjection {
		return (this.projectionReady ??= this.projection());
	}

	/** All new/recovered cognition remains owned by PiHarness's native task graph. */
	async nativePiSession() {
		return withCoreStore(
			this.env,
			async () =>
				this.piHarness.session(
					String(
						(await this.ctx.storage.get<number>(
							"pi-active-conversation-id:v1",
						)) ?? 1,
					),
				),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/** Native inspection is read-only; waking this existing Agent still runs its normal lifecycle. */
	async inspectRecovery(sessionKey: string, operationId?: string) {
		return withCoreStore(
			this.env,
			async () => {
				TediRuntimeRecoveryQuerySchema.parse({ sessionKey, operationId });
				if ((this.state as { sessionKey?: unknown }).sessionKey !== sessionKey)
					throw new Error("pi_recovery_session_mismatch");
				let conversationId =
					(await this.ctx.storage.get<number>(
						"pi-active-conversation-id:v1",
					)) ?? 1;
				if (operationId !== undefined) {
					const owner = await this.ctx.storage.get<number>(
						`pi-operation-conversation:${operationId}`,
					);
					if (owner === undefined)
						throw new Error("pi_recovery_operation_unavailable");
					conversationId = owner;
				}
				const pi = await this.piHarness.pi();
				if (
					!(await pi.conversation(
						conversationId as Parameters<typeof pi.conversation>[0],
						BACKGROUND,
					))
				)
					throw new Error("pi_recovery_conversation_unavailable");
				const operation =
					operationId === undefined
						? undefined
						: await (
								await this.piHarness.storage()
							).submissionByRequest(
								conversationId as Parameters<typeof pi.conversation>[0],
								operationId,
								BACKGROUND,
							);
				if (
					operationId !== undefined &&
					(!operation ||
						operation.requestId !== operationId ||
						operation.conversationId !== conversationId)
				)
					throw new Error("pi_recovery_operation_mismatch");
				return projectPiRecovery({
					sessionKey,
					conversationId,
					inspection: await pi.inspect(BACKGROUND),
					operation,
				});
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async nativeWatch(): Promise<ConversationWatch> {
		return withCoreStore(
			this.env,
			async () => (await this.nativeConversation()).watch(BACKGROUND),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	async nativeConversation(): Promise<Conversation> {
		return withCoreStore(
			this.env,
			async () => {
				const id =
					(await this.ctx.storage.get<number>(
						"pi-active-conversation-id:v1",
					)) ?? ROOT_CONVERSATION_ID;
				if (id === ROOT_CONVERSATION_ID) await this.piHarness.root();
				const pi = await this.piHarness.pi();
				const conversation = await pi.conversation(
					id as Parameters<typeof pi.conversation>[0],
					BACKGROUND,
				);
				if (!conversation) throw new Error("Pi root conversation missing");
				return conversation;
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	/**
	 * Import old active-branch rows as passive entries, never as user submissions.
	 * Each old row has a stable request id. Pi dedup handles crash between import
	 * and marker. Original tables remain readable until retention is decided.
	 */
	async importLegacyHistory(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				if (
					readStoredRuntimeAdmission(this.ctx.storage, this.ctx.id.toString())
				) {
					await this.refreshMessages();
					return;
				}
				return (this.imported ??= this.performLegacyImport().catch((error) => {
					this.imported = undefined;
					throw error;
				}));
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private async performLegacyImport(): Promise<void> {
		if (await this.ctx.storage.get<boolean>("pi:legacy-imported:v1")) {
			await this.refreshMessages();
			return;
		}
		await this.assertLegacySubmissionsSettled();
		const conversation = await this.nativeConversation();
		if ((await conversation.context(BACKGROUND)).entries.length !== 0) {
			// Unmarked Pi data is only acceptable when it consists of this migration.
			// Mixing unrelated Pi data and legacy history could splice conversations.
			const entries = (await conversation.context(BACKGROUND)).entries;
			if (entries.some((entry) => entry.kind !== "tedix.legacy-message")) {
				throw new Error(
					"Unmarked Pi transcript contains non-migration entries",
				);
			}
		}
		for await (const message of this.legacySessions.session().history()) {
			// Legacy history is passive context. A row that cannot be projected
			// (empty, interrupted or unsupported) is skipped and counted, never
			// allowed to make the whole conversation unusable.
			let model: Awaited<ReturnType<typeof this.appProjection.legacy>>;
			try {
				model = await this.appProjection.legacy(message);
			} catch (error) {
				logTediRuntimeFailure("tedi.pi.legacy_message_skipped", error);
				continue;
			}
			if (!model?.length) continue;
			const admitted = await conversation.submit(
				{
					type: "write",
					requestId: `tedix:legacy:v1:${message.id}`,
					entry: {
						kind: "tedix.legacy-message",
						model,
						data: { originalId: message.id, originalRole: message.role },
					},
				},
				BACKGROUND,
			);
			const settled = await admitted.wait(BACKGROUND);
			if (settled.status !== "done")
				throw new Error(`Legacy import failed: ${message.id}`);
			if (settled.type !== "write")
				throw new Error("Passive legacy import returned cognitive input");
			await this.ctx.storage.put(`pi-ui-entry:${settled.entry}`, message);
			this.uiDisplays.set(settled.entry, message);
		}
		await this.ctx.storage.put("pi:legacy-imported:v1", true);
		await this.refreshMessages();
	}

	private async assertLegacySubmissionsSettled(): Promise<void> {
		const tables = [
			...this.ctx.storage.sql.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cf_think_submissions'",
			),
		];
		if (tables.length !== 0) {
			const unsettled = [
				...this.ctx.storage.sql.exec<{ submission_id: string }>(
					"SELECT submission_id FROM cf_think_submissions WHERE status NOT IN ('completed','aborted','skipped','error') LIMIT 1",
				),
			];
			if (unsettled.length !== 0)
				throw new Error(
					"Pending Think submission prevents Pi transcript migration",
				);
		}
		if (await this.ctx.storage.get("facet-pending-submission")) {
			throw new Error(
				"Pending Think facet receipt requires reconciliation before Pi migration",
			);
		}
	}

	async forkForRegeneration(operationId: string): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				const pi = await this.piHarness.pi();
				const sourceId = await this.ctx.storage.get<number>(
					`pi-operation-conversation:${operationId}`,
				);
				if (sourceId === undefined)
					throw new Error(
						"Regeneration original operation has no native conversation owner",
					);
				const source = await pi.conversation(
					sourceId as Parameters<typeof pi.conversation>[0],
					BACKGROUND,
				);
				if (!source)
					throw new Error("Regeneration original conversation missing");
				const original = await (
					await this.piHarness.storage()
				).submissionByRequest(source.id, operationId, BACKGROUND);
				if (
					!original ||
					original.type !== "input" ||
					original.status !== "done"
				)
					throw new Error(
						"Regeneration requires an exact completed input submission",
					);
				const entries = await source.entries(
					{ maxEntryId: original.entry },
					2,
					undefined,
					BACKGROUND,
				);
				const previous = entries.items.find(
					(entry) => entry.id < original.entry,
				);
				const branch = previous
					? await source.fork(
							previous.id,
							{ ownership: { kind: "ownerless" } },
							BACKGROUND,
						)
					: await pi.createConversation(
							{ ownership: { kind: "ownerless" } },
							BACKGROUND,
						);
				await this.ctx.storage.put("pi-active-conversation-id:v1", branch.id);
				await this.onPiMessagesCleared();
				await this.refreshMessages();
			},
			(promise) => this.ctx.waitUntil(promise),
		);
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
