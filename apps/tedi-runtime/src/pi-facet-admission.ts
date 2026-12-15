import { withCoreStore } from "@tedix/db/core-store/scope";
import { findRuntimeAdmissionIdentity } from "@tedix/db/queries/durable-sqlite/runtime-admission";
import { openRuntimeAdmissionStore } from "@tedix/db/runtime-admission-store/store";
import {
	privateInferenceOriginGuard,
	inferenceOriginHash,
	type NativeRootProof,
} from "./runtime-inference-origin";
import {
	RuntimeAdmissionDO,
	readStoredRuntimeAdmission,
} from "./runtime-admission-do";
import type { FacetAdmissionCustody } from "./runtime-admission-types";
import { Agent } from "agents";
import type { FacetAdmissionResponse } from "./pi-agent";

/** The accepted run identity row from runtime admission storage, if recorded. */
export function admissionIdentity(
	storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
	runId: string,
): { record: string; input: string } | undefined {
	return findRuntimeAdmissionIdentity(
		openRuntimeAdmissionStore(storage),
		runId,
	);
}

export function admissionJson(value: unknown): string | undefined {
	return JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
				)
			: item,
	);
}

export abstract class PiFacetAdmission<
	Env extends Cloudflare.Env,
	State,
> extends Agent<Env, State> {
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
	protected deferFacetPiStartup(): boolean {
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
	protected admissionAdapter?: RuntimeAdmissionDO;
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
}
