/**
 * Named tedi memory document queries. The shared store and an organization's
 * owner object run the same operations; scope always comes from the routing
 * boundary, never from the request input.
 */

import type { MemoryOwnerScope } from "@tedix/api-contract/schemas/memory-graph";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { DbQueryClient } from "../query-client";
import type { TediMemoryDocumentKind } from "../schema/tedi-memory";
import { tediMemoryDocuments as ownerDocuments } from "../tenant-store/memory-schema/tedi-memory";
import {
	authorizeMemoryOwner,
	memoryStoreName,
	type MemoryOwnerAccess,
} from "../tenant-store/memory-owner";
import type { TenantStore } from "../tenant-store/store";
import {
	appendTediMemoryDocumentVersion,
	getCurrentTediMemoryDocument,
	getTediMemoryRevisionRow,
	insertTediMemoryBundle,
	listCurrentTediMemoryNotes,
	saveTediMemoryRevisionReview,
	type AppendTediMemoryVersionParams,
	type TediMemoryBundleRow,
	type TediDocumentTable,
} from "./tedi-memory/documents";
import {
	getTediMemoryDocumentVersion,
	listTediMemoryDocumentHistory,
	listTediMemoryDocumentKeys,
	listTediMemoryDocumentVersions,
} from "./tedi-memory/history";

export interface TediMemoryStoreScope {
	organizationId: string;
	tediId: string;
}
type Document = { kind: TediMemoryDocumentKind; name: string };
interface Context {
	table?: TediDocumentTable;
	db: DbQueryClient;
	scope: TediMemoryStoreScope;
	/** Shared-store writes check the organization's route in the same statement. */
	fenced: boolean;
}

const operations = {
	current: (c: Context, input: Document) =>
		getCurrentTediMemoryDocument(c.db, { ...c.scope, ...input }, c.table),
	version: (c: Context, input: Document & { version: number }) =>
		getTediMemoryDocumentVersion(c.db, { ...c.scope, ...input }, c.table),
	versions: (c: Context, input: Document & { limit: number }) =>
		listTediMemoryDocumentVersions(c.db, { ...c.scope, ...input }, c.table),
	history: (c: Context, input: Document) =>
		listTediMemoryDocumentHistory(c.db, { ...c.scope, ...input }, c.table),
	documents: (c: Context, _input: Record<string, never>) =>
		listTediMemoryDocumentKeys(c.db, c.scope, c.table),
	notes: (c: Context, _input: Record<string, never>) =>
		listCurrentTediMemoryNotes(c.db, c.scope, c.table),
	revision: (c: Context, input: { revisionId: string; document?: Document }) =>
		getTediMemoryRevisionRow(c.db, { ...c.scope, ...input }, c.table),
	review: (
		c: Context,
		input: {
			revisionId: string;
			document?: Document;
			previous: MemoryRevision | null;
			next: MemoryRevision;
		},
	) =>
		saveTediMemoryRevisionReview(
			c.db,
			{ ...c.scope, ...input },
			{ fenced: c.fenced },
			c.table,
		),
	append: (
		c: Context,
		input: Omit<AppendTediMemoryVersionParams, keyof TediMemoryStoreScope>,
	) =>
		appendTediMemoryDocumentVersion(
			c.db,
			{ ...input, ...c.scope },
			{ fenced: c.fenced },
			c.table,
		),
	importBundle: (c: Context, rows: TediMemoryBundleRow[]) =>
		insertTediMemoryBundle(c.db, c.scope, rows, { fenced: c.fenced }, c.table),
};

export type TediMemoryOperation = keyof typeof operations;
export type TediMemoryQuery<
	K extends TediMemoryOperation = TediMemoryOperation,
> = {
	[P in K]: { operation: P; input: Parameters<(typeof operations)[P]>[1] };
}[K];
export type TediMemoryQueryResult<K extends TediMemoryOperation> = Awaited<
	ReturnType<(typeof operations)[K]>
>;
/** One tedi's documents in whichever store is authoritative. */
export type TediMemoryStore = <K extends TediMemoryOperation>(
	query: TediMemoryQuery<K>,
) => Promise<TediMemoryQueryResult<K>>;

const WRITE_OPERATIONS: ReadonlySet<string> = new Set([
	"review",
	"append",
	"importBundle",
]);
export const isTediMemoryWrite = (query: { operation: string }) =>
	WRITE_OPERATIONS.has(query.operation);

/** Dispatch only named operations; this boundary never accepts SQL or callbacks. */
export async function executeTediMemoryQuery<K extends TediMemoryOperation>(
	context: Context,
	query: TediMemoryQuery<K>,
): Promise<TediMemoryQueryResult<K>> {
	if (!Object.hasOwn(operations, query.operation))
		throw new Error("Unknown tedi memory operation");
	if (!context.scope.organizationId?.trim() || !context.scope.tediId?.trim())
		throw new Error("Tedi memory requires an organization and a tedi");
	const operation = operations[query.operation] as (
		context: Context,
		input: TediMemoryQuery<K>["input"],
	) => ReturnType<(typeof operations)[K]>;
	return (await operation(context, query.input)) as TediMemoryQueryResult<K>;
}

/** The shared store; writes are refused once the organization has moved. */
export function sharedTediMemoryStore(
	db: DbQueryClient,
	scope: TediMemoryStoreScope,
): TediMemoryStore {
	const bound = { organizationId: scope.organizationId, tediId: scope.tediId };
	return (query) =>
		executeTediMemoryQuery({ db, scope: bound, fenced: true }, query);
}

/** A store inside the owner object, where its move state is the fence. */
export function localTediMemoryStore(
	db: DbQueryClient,
	scope: TediMemoryStoreScope,
): TediMemoryStore {
	const bound = { organizationId: scope.organizationId, tediId: scope.tediId };
	return (query) =>
		executeTediMemoryQuery(
			{ db, scope: bound, fenced: false, table: ownerDocuments },
			query,
		);
}

export type OrganizationMemoryOwner = Extract<
	MemoryOwnerScope,
	{ kind: "organization" }
>;

/** Route to the organization owner object after the gateway authorized the tedi. */
export async function queryOwnedTediMemory<K extends TediMemoryOperation>(
	config: { namespace: DurableObjectNamespace<TenantStore>; env: unknown },
	requested: OrganizationMemoryOwner,
	access: MemoryOwnerAccess,
	tediId: string,
	query: TediMemoryQuery<K>,
): Promise<TediMemoryQueryResult<K>> {
	const owner = authorizeMemoryOwner(requested, access);
	if (owner.kind !== "organization")
		throw new Error("Tedi memory belongs to an organization owner");
	const store = durableObjectStubByName(
		config.namespace,
		config.env,
		memoryStoreName(owner),
	);
	return store.ownedTediMemory(
		owner,
		tediId,
		query as TediMemoryQuery,
	) as Promise<TediMemoryQueryResult<K>>;
}
