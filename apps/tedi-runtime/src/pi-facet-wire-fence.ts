import { admissionIdentity, admissionJson } from "./pi-admission-identity";
import {
	RuntimeAdmissionDO,
	readStoredRuntimeAdmission,
} from "./runtime-admission-do";
import type { FacetAdmissionCustody } from "./runtime-admission-types";
import {
	privateInferenceOriginGuard,
	inferenceOriginHash,
	type NativeRootProof,
} from "./runtime-inference-origin";

export interface FacetAdmissionRun {
	runId: string;
	operationId: string;
	sessionKey: string;
	parentGeneration: number;
	principalId: string;
}

interface FacetWireContext {
	readonly storage: DurableObjectStorage;
	readonly objectId: string;
	readonly identityName: string;
	readonly custody: FacetAdmissionCustody | undefined;
	// These values are read again when the guarded wire dispatches.
	readonly name: string;
	readonly state: unknown;
	readonly admissionRun: FacetAdmissionRun | undefined;
	readonly inferenceRoot: NativeRootProof | undefined;
	className(): string | null;
	normalizeConfiguration(
		configuration: Record<string, unknown>,
	): Record<string, unknown>;
}

export function captureFacetWireFence(facet: FacetWireContext): () => void {
	const { storage, objectId } = facet;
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
			facet.name,
		]);
	const markerPin = markers();
	if (selected || facet.inferenceRoot) {
		const custody = facet.custody;
		if (
			!custody ||
			custody.objectId !== objectId ||
			storage.kv.get("cf_agents_is_facet") !== true ||
			storage.kv.get("cf_agents_facet_name") !== custody.facetName ||
			admissionJson(storage.kv.get("cf_agents_parent_path")) !==
				admissionJson(custody.parentPath) ||
			facet.name !== custody.facetName ||
			facet.identityName !== custody.identityName
		)
			throw new Error("Facet wire lacks verified local facet custody");
	}
	const adapter = selected
		? new RuntimeAdmissionDO(storage, selected.owner)
		: null;
	if (
		adapter &&
		(!journal || !journal.runId || !journal.operationId || !journal.sessionKey)
	)
		throw new Error("Facet wire has no original operation journal");
	const bindingPin = admissionJson(facet.admissionRun);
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
		(!facet.admissionRun ||
			facet.admissionRun.operationId !== accepted.runId ||
			facet.admissionRun.principalId !== accepted.principalId ||
			facet.admissionRun.sessionKey !== accepted.sessionKey ||
			!source ||
			source.parentGeneration !== facet.admissionRun.parentGeneration ||
			source.parentRunId !== facet.admissionRun.runId ||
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
		facet.className() === "SynthesisSessionFacet" &&
		!Object.hasOwn(source.configuration, "modelRef")
	)
		throw new Error("Synthesis wire original input has no model pin");
	const normalized = source
		? facet.normalizeConfiguration(source.configuration)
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
	const configPin = configuration(facet.state);
	if (
		normalized &&
		Object.entries(normalized).some(
			([key, value]) =>
				admissionJson((facet.state as Record<string, unknown>)[key]) !==
				admissionJson(value),
		)
	)
		throw new Error("Facet wire state differs from accepted configuration");
	const rootPin = admissionJson(facet.inferenceRoot);
	const recheck = () => {
		if (admissionJson(facet.inferenceRoot) !== rootPin)
			throw new Error("Facet wire original root assertion changed");
		const current = readStoredRuntimeAdmission(storage, objectId);
		if (Boolean(current) !== Boolean(selected))
			throw new Error("Facet wire admission selection changed");
		if (
			markers() !== markerPin ||
			admissionJson(facet.admissionRun) !== bindingPin ||
			admissionJson(storage.kv.get("pi-admitted-operation:v1")) !== journalPin
		)
			throw new Error("Facet wire original custody changed");
		const persisted = storage.sql
			.exec<{ state: string }>(
				"SELECT state FROM cf_agents_state WHERE id='cf_state_row_id'",
			)
			.toArray()[0];
		if (
			configuration(facet.state) !== configPin ||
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
			const state = facet.state as {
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
	const root = facet.inferenceRoot;
	// Test/non-parent hosts without original root evidence remain uncaptured, not fabricated.
	if (!root) return recheck;
	const metadata = (
		facet.state as {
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
	const parentPath = storage.kv.get<Array<{ className: string; name: string }>>(
		"cf_agents_parent_path",
	);
	const className = facet.className();
	if (!facetName || !Array.isArray(parentPath) || !className)
		throw new Error("Facet origin lacks native path");
	const selectedOrigin = {
		generation: accepted?.generation ?? 0,
		owner: { orgId: root.owner.orgId, tediId: root.owner.tediId, objectId },
		className,
		identityName: facet.identityName,
		facetName,
		path: [...parentPath, { className, name: facetName }],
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
			configurationHash: inferenceOriginHash(configuration(facet.state)),
		},
		recheck,
	);
}
