import type { MemoryOwnerScope } from "@tedix/api-contract/schemas/memory-graph";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { DbClient } from "../../client";
import type { TenantScope } from "../../tenant-scope";
import {
	authorizeMemoryOwner,
	memoryStoreName,
	type MemoryOwnerAccess,
} from "../../tenant-store/memory-owner";
import type { TenantStore } from "../../tenant-store/store";
import type { TenantStorePlane } from "../durable-sqlite/tenant-store";
import { auditMemoryGraph, type BrainAuditInput } from "../memory-audit";
import { createMemoryEntity, getMemoryEntity } from "../memory-entities";
import { getMemoryEntityMentionState } from "../memory-entity-mention-reads";
import { recordMemoryEntityMention } from "../memory-entity-mentions";
import {
	proposeMemoryEntityResolution,
	proposeMemoryEntityResolutionRollback,
	reviewMemoryEntityResolutionProposal,
} from "../memory-entity-resolution";
import * as localLinks from "../tenant-memory/auto-linking";
import { browseMemory as localBrowseMemory } from "../tenant-memory/browse";
import {
	createCuriosityItem as localCreateCuriosityItem,
	listCuriosityQueue as localListCuriosityQueue,
} from "../tenant-memory/curiosity";
import { getOrCreateDomain as localGetOrCreateDomain } from "../tenant-memory/domains";
import {
	getExpertise as localGetExpertise,
	recalculateExpertise as localRecalculateExpertise,
} from "../tenant-memory/expertise";
import * as localCitations from "../tenant-memory/fact-citations";
import * as localFacts from "../tenant-memory/facts";
import { getMemoryHealthExtended as localGetMemoryHealthExtended } from "../tenant-memory/health";
import * as localRecall from "../tenant-memory/hybrid-recall";
import { lexicalRecall as localLexicalRecall } from "../tenant-memory/lexical-recall";
import {
	createOptimizationSignal as localCreateOptimizationSignal,
	listOptimizationSignals as localListOptimizationSignals,
} from "../tenant-memory/optimization-signals";
import { getMemoryGraphStats as localGetMemoryGraphStats } from "../tenant-memory/stats";
import * as sharedLinks from "./auto-linking";
import { browseMemory as sharedBrowseMemory } from "./browse";
import {
	createCuriosityItem as sharedCreateCuriosityItem,
	listCuriosityQueue as sharedListCuriosityQueue,
} from "./curiosity";
import { getOrCreateDomain as sharedGetOrCreateDomain } from "./domains";
import {
	getExpertise as sharedGetExpertise,
	recalculateExpertise as sharedRecalculateExpertise,
} from "./expertise";
import * as sharedCitations from "./fact-citations";
import * as sharedFacts from "./facts";
import { getMemoryHealthExtended as sharedGetMemoryHealthExtended } from "./health";
import * as sharedRecall from "./hybrid-recall";
import { lexicalRecall as sharedLexicalRecall } from "./lexical-recall";
import {
	createOptimizationSignal as sharedCreateOptimizationSignal,
	listOptimizationSignals as sharedListOptimizationSignals,
} from "./optimization-signals";
import type { RecallScope } from "./recall-types";
import { getMemoryGraphStats as sharedGetMemoryGraphStats } from "./stats";
import { selectMemoryStore } from "./tenant-store";

type Store = ReturnType<typeof selectMemoryStore>;
type ScopedInput<F extends (...args: never[]) => unknown> = Omit<
	Parameters<F>[1],
	keyof TenantScope
>;
type RecallInput = Omit<RecallScope, keyof TenantScope> & {
	query: string;
};

// Scope always comes from the routing boundary, never from request payloads.
function memoryOperations(local: boolean) {
	const facts = local ? localFacts : sharedFacts;
	const browseMemory = local ? localBrowseMemory : sharedBrowseMemory;
	const recall = local ? localRecall : sharedRecall;
	const lexicalRecall = local ? localLexicalRecall : sharedLexicalRecall;
	const citations = local ? localCitations : sharedCitations;
	const links = local ? localLinks : sharedLinks;
	const getOrCreateDomain = local
		? localGetOrCreateDomain
		: sharedGetOrCreateDomain;
	const getExpertise = local ? localGetExpertise : sharedGetExpertise;
	const recalculateExpertise = local
		? localRecalculateExpertise
		: sharedRecalculateExpertise;
	const getMemoryHealthExtended = local
		? localGetMemoryHealthExtended
		: sharedGetMemoryHealthExtended;
	const getMemoryGraphStats = local
		? localGetMemoryGraphStats
		: sharedGetMemoryGraphStats;
	const createCuriosityItem = local
		? localCreateCuriosityItem
		: sharedCreateCuriosityItem;
	const listCuriosityQueue = local
		? localListCuriosityQueue
		: sharedListCuriosityQueue;
	const createOptimizationSignal = local
		? localCreateOptimizationSignal
		: sharedCreateOptimizationSignal;
	const listOptimizationSignals = local
		? localListOptimizationSignals
		: sharedListOptimizationSignals;
	return {
		expertise: (
			store: Store,
			scope: TenantScope,
			input: { tediId: string; domainId?: string },
		) => getExpertise(store.db, scope, input.tediId, input.domainId),
		recalculateExpertise: (
			store: Store,
			scope: TenantScope,
			input: { tediId: string; domainId: string },
		) => recalculateExpertise(store.db, scope, input.tediId, input.domainId),
		health: (store: Store, scope: TenantScope, _input: Record<string, never>) =>
			getMemoryHealthExtended(store.db, scope),
		stats: (store: Store, scope: TenantScope, _input: Record<string, never>) =>
			getMemoryGraphStats(store.db, scope),
		createCuriosity: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof createCuriosityItem>,
		) => createCuriosityItem(store.db, { ...input, ...scope }),
		curiosity: (
			store: Store,
			scope: TenantScope,
			input: NonNullable<Parameters<typeof listCuriosityQueue>[2]>,
		) => listCuriosityQueue(store.db, scope, input),
		createOptimizationSignal: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof createOptimizationSignal>,
		) => createOptimizationSignal(store.db, { ...input, ...scope }),
		optimizationSignals: (
			store: Store,
			scope: TenantScope,
			input: NonNullable<Parameters<typeof listOptimizationSignals>[2]>,
		) => listOptimizationSignals(store.db, scope, input),
		browse: (
			store: Store,
			scope: TenantScope,
			input: Omit<Parameters<typeof browseMemory>[1], keyof TenantScope>,
		) => browseMemory(store.db, { ...input, ...scope }),
		createFact: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof facts.createFact>,
		) => facts.createFact(store.db, { ...input, ...scope }),
		getFact: (store: Store, scope: TenantScope, input: { factId: string }) =>
			facts.getFactById(store.db, scope, input.factId),
		updateFact: (
			store: Store,
			scope: TenantScope,
			input: {
				factId: string;
				updates: Parameters<typeof facts.updateFact>[3];
			},
		) => facts.updateFact(store.db, scope, input.factId, input.updates),
		topicFacts: (
			store: Store,
			scope: TenantScope,
			input: { topicKey: string },
		) => facts.findCurrentFactsByTopicKey(store.db, scope, input.topicKey),
		sourceFact: (
			store: Store,
			scope: TenantScope,
			input: { sourceHash: string },
		) => facts.findFactBySourceHash(store.db, scope, input.sourceHash),
		domain: (
			store: Store,
			scope: TenantScope,
			input: { name: string; description?: string },
		) => getOrCreateDomain(store.db, scope, input.name, input.description),
		lexicalRecall: (store: Store, scope: TenantScope, input: RecallInput) =>
			lexicalRecall(store.db, { ...input, ...scope }, input.query),
		graphRecall: (store: Store, scope: TenantScope, input: RecallInput) =>
			recall.graphRecall(store.db, { ...input, ...scope }, input.query),
		temporalRecall: (store: Store, scope: TenantScope, input: RecallInput) =>
			recall.temporalRecall(store.db, { ...input, ...scope }, input.query),
		hydrateRecall: (
			store: Store,
			scope: TenantScope,
			input: Omit<RecallScope, keyof TenantScope> & { factIds: string[] },
		) => recall.hydrateRecall(store.db, { ...input, ...scope }, input.factIds),
		recordRecallAccess: (
			store: Store,
			scope: TenantScope,
			input: { factIds: string[] },
		) => recall.recordRecallAccess(store.db, scope, input.factIds),
		createEntity: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof createMemoryEntity>,
		) =>
			createMemoryEntity(store.db, { ...input, ...scope }, store.entityTables),
		getEntity: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof getMemoryEntity>,
		) => getMemoryEntity(store.db, { ...input, ...scope }, store.entityTables),
		recordMention: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof recordMemoryEntityMention>,
		) =>
			recordMemoryEntityMention(
				store.db,
				{ ...input, ...scope },
				store.entityTables,
			),
		proposeResolution: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof proposeMemoryEntityResolution> & {
				mentionId: string;
			},
		) =>
			proposeMemoryEntityResolution(
				store.db,
				{ ...input, ...scope },
				store.entityTables,
			),
		proposeRollback: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof proposeMemoryEntityResolutionRollback>,
		) =>
			proposeMemoryEntityResolutionRollback(
				store.db,
				{
					...input,
					...scope,
				},
				store.entityTables,
			),
		reviewResolution: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof reviewMemoryEntityResolutionProposal>,
		) =>
			reviewMemoryEntityResolutionProposal(
				store.db,
				{
					...input,
					...scope,
				},
				store.entityTables,
			),
		mentionState: (
			store: Store,
			scope: TenantScope,
			input: ScopedInput<typeof getMemoryEntityMentionState>,
		) =>
			getMemoryEntityMentionState(
				store.db,
				{ ...input, ...scope },
				store.entityTables,
			),
		autoLinkFacts: (
			store: Store,
			scope: TenantScope,
			input: Omit<sharedLinks.AutoLinkScope, keyof TenantScope>,
		) => links.listAutoLinkFacts(store.db, { ...input, ...scope }),
		createAutoLink: (
			store: Store,
			scope: TenantScope,
			input: {
				selection: Omit<sharedLinks.AutoLinkScope, keyof TenantScope>;
				edge: Parameters<typeof links.createAutoLinkEdge>[2];
			},
		) =>
			links.createAutoLinkEdge(
				store.db,
				{ ...input.selection, ...scope },
				input.edge,
			),
		citationDependents: (
			store: Store,
			scope: TenantScope,
			input: { factIds: string[] },
		) => citations.findCitationDependents(store.db, scope, input.factIds),
		audit: (
			store: Store,
			scope: TenantScope,
			input: { tediId: string; filters?: BrainAuditInput },
		) =>
			auditMemoryGraph(
				{
					db: local ? store.auditDb : store.db,
					...scope,
					tediId: input.tediId,
				},
				input.filters,
			),
	};
}
const operations = memoryOperations(false);
const tenantOperations = memoryOperations(true);
export type MemoryOperation = keyof typeof operations;
export type MemoryQuery<K extends MemoryOperation = MemoryOperation> = {
	[P in K]: { operation: P; input: Parameters<(typeof operations)[P]>[2] };
}[K];
export type MemoryQueryResult<K extends MemoryOperation> = Awaited<
	ReturnType<(typeof operations)[K]>
>;

/** Dispatch only named memory queries; this boundary never accepts SQL or callbacks. */
export async function executeMemoryQuery<K extends MemoryOperation>(
	store: Store,
	scope: TenantScope,
	query: MemoryQuery<K>,
): Promise<MemoryQueryResult<K>> {
	if (!Object.hasOwn(operations, query.operation))
		throw new Error("Unknown memory operation");
	// The discriminated request couples each input to its handler. Indexing a
	// mapped union loses that relationship in TypeScript.
	const operation = (store.entityTables ? tenantOperations : operations)[
		query.operation
	] as (
		store: Store,
		scope: TenantScope,
		input: MemoryQuery<K>["input"],
	) => ReturnType<(typeof operations)[K]>;
	return (await operation(store, scope, query.input)) as MemoryQueryResult<K>;
}

export type MemoryQueryConfig =
	| { plane: Extract<TenantStorePlane, "platform-d1">; db: DbClient }
	| {
			plane: Extract<TenantStorePlane, "do-local-sqlite">;
			namespace: DurableObjectNamespace<TenantStore>;
			env: unknown;
	  };

/**
 * Route an explicitly owned memory store after gateway authentication and
 * per-fact authorization. Organization access does not consult workspace IDs.
 * Shared D1 cannot enforce new workspace/personal partitions, so rejects them.
 */
export async function queryOwnedMemory<K extends MemoryOperation>(
	config: MemoryQueryConfig,
	requested: MemoryOwnerScope,
	access: MemoryOwnerAccess,
	query: MemoryQuery<K>,
): Promise<MemoryQueryResult<K>> {
	const owner = authorizeMemoryOwner(requested, access);
	if (config.plane === "platform-d1") {
		if (owner.kind !== "organization")
			throw new Error("Scoped memory requires an owner-partitioned store");
		return executeMemoryQuery(
			selectMemoryStore(config),
			{ organizationId: owner.organizationId },
			query,
		);
	}
	const store = durableObjectStubByName(
		config.namespace,
		config.env,
		memoryStoreName(owner),
	);
	return store.ownedMemory(owner, query as MemoryQuery) as Promise<
		MemoryQueryResult<K>
	>;
}
