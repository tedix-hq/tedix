/**
 * TenantStore: one SQLite Durable Object per workspace.
 *
 * The object migrates its own database when it wakes, binds itself to the
 * first scope it serves, and rejects any other scope afterwards. Domain RPC
 * methods must validate scope before touching data. Use `bindScope` for normal
 * operations and `assertReadScope` for inspection that must not create an identity.
 */
import { DurableObject } from "cloudflare:workers";
import { eq, getColumns } from "drizzle-orm";
import {
	drizzle,
	type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { tenantStoreMigrations } from "./migrations";
import {
	executeMemoryQuery,
	type MemoryQuery,
} from "../queries/memory-graph/tenant-rpc";
import { executeOwnerProjection } from "../queries/memory-graph/owner-projection";
import { selectMemoryStore } from "../queries/memory-graph/tenant-store";
import {
	executeOwnedTediMemory,
	executeTediMemoryMove,
	type TediMemoryMoveOperation,
} from "../queries/tedi-memory-owner";
import type { TediMemoryQuery } from "../queries/tedi-memory-store";
import {
	requireWorkspaceScope,
	tenantStoreName,
	type WorkspaceTenantScope,
} from "./router";
import {
	tenantStoreIdentity,
	tenantStoreImportBatches,
	memoryStoreIdentity,
} from "./schema";
import { memoryOwnerId, memoryStoreName } from "./memory-owner";
import {
	MemoryOwnerScopeSchema,
	type MemoryOwnerScope,
} from "@tedix/api-contract/schemas/memory-graph";
import { osOutputRevisions, osOutputs } from "./outputs-schema";
import type { TenantScope } from "../tenant-scope";

/** Rows per import call; each row is one statement inside one transaction. */
export const TENANT_STORE_IMPORT_MAX_ROWS = 1000;

/** A raw SQLite row keyed by SQL column name. */
export type TenantStoreImportRow = Record<
	string,
	string | number | null | ArrayBuffer
>;

export interface TenantStoreImportBatch {
	/** Stable per source chunk; a repeated ID returns the first receipt. */
	batchId: string;
	/** SQL name of a table in the store definition's `importTables`. */
	table: string;
	rows: TenantStoreImportRow[];
}

export interface TenantStoreImportResult {
	batchId: string;
	table: string;
	rowCount: number;
	status: "imported" | "duplicate";
}

/** The one workspace an object serves and when it was first bound. */
export interface TenantStoreIdentity extends WorkspaceTenantScope {
	createdAt: string;
}

export interface TenantStoreDescription extends TenantStoreIdentity {
	migrations: string[];
}

/** Schema chain and import targets one TenantStore class serves. */
export interface TenantStoreDefinition {
	migrations: Record<string, string>;
	/** Tables `importRowsSync` may load, keyed by SQL table name. */
	importTables: Record<string, SQLiteTable>;
}

/** Document transfers copy a file and its revisions between workspaces. */
export const tenantStoreDefinition: TenantStoreDefinition = {
	migrations: tenantStoreMigrations,
	importTables: {
		os_outputs: osOutputs,
		os_output_revisions: osOutputRevisions,
	},
};

/** Scope columns that imported rows must match when a table has them. */
const SCOPE_COLUMNS = {
	organization_id: "organizationId",
	org_id: "organizationId",
	workspace_id: "workspaceId",
} as const satisfies Record<string, keyof WorkspaceTenantScope>;

export class TenantStore<Env = unknown> extends DurableObject<Env> {
	protected readonly db: DrizzleSqliteDODatabase;
	readonly #definition: TenantStoreDefinition;

	constructor(
		ctx: DurableObjectState,
		env: Env,
		definition: TenantStoreDefinition = tenantStoreDefinition,
	) {
		super(ctx, env);
		this.#definition = definition;
		this.db = drizzle(ctx.storage);
		// Migrate on wake; no request runs against an old schema.
		void ctx.blockConcurrencyWhile(async () => {
			migrate(this.db, { migrations: definition.migrations });
		});
	}

	memory(scope: TenantScope, query: MemoryQuery): Promise<unknown> {
		const bound = this.bindScope(scope);
		return executeMemoryQuery(
			selectMemoryStore({
				plane: "do-local-sqlite",
				storage: this.ctx.storage,
			}),
			bound,
			query,
		);
	}

	/** Internal data RPC; gateway callers must authorize the owner and fact policy first. */
	ownedMemory(
		requested: MemoryOwnerScope,
		query: MemoryQuery,
	): Promise<unknown> {
		const owner = this.bindMemoryOwner(requested);
		return executeMemoryQuery(
			selectMemoryStore({
				plane: "do-local-sqlite",
				storage: this.ctx.storage,
			}),
			{ organizationId: owner.organizationId },
			query,
		);
	}

	/** Internal graph pilot port, separate from user-facing memory queries. */
	ownedMemoryProjection(
		requested: MemoryOwnerScope,
		operation: Parameters<typeof executeOwnerProjection>[2],
	): Promise<unknown> {
		if (requested.kind !== "organization")
			throw new Error("The graph pilot requires an organization owner");
		const owner = this.bindMemoryOwner(requested);
		const { db } = selectMemoryStore({
			plane: "do-local-sqlite",
			storage: this.ctx.storage,
		});
		return executeOwnerProjection(db, owner.organizationId, operation);
	}

	/** Internal data RPC; the gateway authorizes the tedi before routing here. */
	ownedTediMemory(
		requested: MemoryOwnerScope,
		tediId: string,
		query: TediMemoryQuery,
	): Promise<unknown> {
		if (requested.kind !== "organization")
			throw new Error("Tedi memory requires an organization owner");
		const owner = this.bindMemoryOwner(requested);
		const { db } = selectMemoryStore({
			plane: "do-local-sqlite",
			storage: this.ctx.storage,
		});
		return executeOwnedTediMemory(db, owner.organizationId, tediId, query);
	}

	/** Internal operator port for copying an organization's tedi memory in and out. */
	ownedTediMemoryMove(
		requested: MemoryOwnerScope,
		operation: TediMemoryMoveOperation,
	): Promise<unknown> {
		if (requested.kind !== "organization")
			throw new Error("Tedi memory requires an organization owner");
		const owner = this.bindMemoryOwner(requested);
		const { db } = selectMemoryStore({
			plane: "do-local-sqlite",
			storage: this.ctx.storage,
		});
		return executeTediMemoryMove(db, owner.organizationId, operation);
	}

	private bindMemoryOwner(requested: MemoryOwnerScope): MemoryOwnerScope {
		const owner = MemoryOwnerScopeSchema.parse(requested);
		if (this.ctx.id.name !== memoryStoreName(owner))
			throw new Error("Memory owner does not match this object");
		if (this.db.select().from(tenantStoreIdentity).get())
			throw new Error("Workspace data cannot be reclassified as owned memory");
		const identity = this.db.select().from(memoryStoreIdentity).get();
		if (identity) {
			if (
				identity.organizationId !== owner.organizationId ||
				identity.kind !== owner.kind ||
				identity.ownerId !== memoryOwnerId(owner)
			)
				throw new Error("Memory owner does not match the stored identity");
		} else {
			this.db
				.insert(memoryStoreIdentity)
				.values({
					slot: 1,
					organizationId: owner.organizationId,
					kind: owner.kind,
					ownerId: memoryOwnerId(owner),
					createdAt: new Date().toISOString(),
				})
				.run();
		}
		return owner;
	}

	/** The bound scope, creation time and applied migrations. */
	describe(scope: TenantScope): TenantStoreDescription {
		const identity = this.bindScope(scope);
		const migrations = this.ctx.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM __drizzle_migrations ORDER BY id",
			)
			.toArray()
			.map((row) => row.name);
		return { ...identity, migrations };
	}

	/**
	 * Load one chunk of rows, all or nothing, inside the caller's transaction.
	 * Values are written as stored (no Drizzle mapping). Used by document
	 * transfers between workspaces and the local demo seed; not an RPC.
	 */
	protected importRowsSync(
		scope: TenantScope,
		batch: TenantStoreImportBatch,
	): TenantStoreImportResult {
		const bound = this.bindScope(scope);
		if (!batch.batchId?.trim()) {
			throw new Error("TenantStore import requires batchId");
		}
		const table = this.#definition.importTables[batch.table];
		if (!table) {
			throw new Error(`TenantStore cannot import table ${batch.table}`);
		}
		if (batch.rows.length > TENANT_STORE_IMPORT_MAX_ROWS) {
			throw new Error(
				`TenantStore import batch exceeds ${TENANT_STORE_IMPORT_MAX_ROWS} rows`,
			);
		}

		const receipt = this.db
			.select()
			.from(tenantStoreImportBatches)
			.where(eq(tenantStoreImportBatches.batchId, batch.batchId))
			.get();
		if (receipt) {
			if (receipt.tableName !== batch.table) {
				throw new Error(
					`TenantStore import batch ${batch.batchId} was already used for ${receipt.tableName}`,
				);
			}
			return {
				batchId: receipt.batchId,
				table: receipt.tableName,
				rowCount: receipt.rowCount,
				status: "duplicate",
			};
		}

		const { name: tableName } = getTableConfig(table);
		const knownColumns = new Set(
			Object.values(getColumns(table)).map((column) => column.name),
		);
		const statements = batch.rows.map((row) =>
			buildInsert(tableName, knownColumns, bound, row),
		);
		const importedAt = new Date().toISOString();
		this.ctx.storage.transactionSync(() => {
			for (const { query, values } of statements) {
				this.ctx.storage.sql.exec(query, ...values);
			}
			this.db
				.insert(tenantStoreImportBatches)
				.values({
					batchId: batch.batchId,
					tableName: batch.table,
					rowCount: statements.length,
					importedAt,
				})
				.run();
		});
		return {
			batchId: batch.batchId,
			table: batch.table,
			rowCount: statements.length,
			status: "imported",
		};
	}

	/**
	 * Bind this object to its first scope and reject any other scope.
	 * Every RPC method must call this before touching data.
	 */
	protected bindScope(scope: TenantScope): TenantStoreIdentity {
		const requested = requireWorkspaceScope(scope);
		let identity = this.readIdentityForScope(requested);
		if (!identity) {
			identity = {
				slot: 1,
				...requested,
				createdAt: new Date().toISOString(),
			};
			this.db.insert(tenantStoreIdentity).values(identity).run();
		}
		return {
			organizationId: identity.organizationId,
			workspaceId: identity.workspaceId,
			createdAt: identity.createdAt,
		};
	}

	protected assertReadScope(scope: TenantScope): void {
		const identity = this.readIdentityForScope(requireWorkspaceScope(scope));
		if (!identity && this.ctx.id.name === undefined) {
			throw new Error("TenantStore read requires a named or bound object");
		}
	}

	private readIdentityForScope(requested: WorkspaceTenantScope) {
		const expectedName = this.ctx.id.name;
		if (
			expectedName !== undefined &&
			expectedName !== tenantStoreName(requested)
		) {
			throw new Error("TenantStore scope does not match this object");
		}
		const identity = this.db.select().from(tenantStoreIdentity).get();
		if (
			identity &&
			(identity.organizationId !== requested.organizationId ||
				identity.workspaceId !== requested.workspaceId)
		) {
			throw new Error("TenantStore scope does not match this object");
		}
		return identity;
	}
}

function buildInsert(
	tableName: string,
	knownColumns: ReadonlySet<string>,
	scope: WorkspaceTenantScope,
	row: TenantStoreImportRow,
): { query: string; values: (string | number | null | ArrayBuffer)[] } {
	const columns = Object.keys(row);
	if (columns.length === 0) {
		throw new Error(`TenantStore import row for ${tableName} is empty`);
	}
	for (const column of columns) {
		if (!knownColumns.has(column)) {
			throw new Error(
				`TenantStore import: ${tableName} has no column ${column}`,
			);
		}
		const value = row[column];
		if (
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number" &&
			!(value instanceof ArrayBuffer)
		) {
			throw new Error(
				`TenantStore import: ${tableName}.${column} has an unsupported value`,
			);
		}
	}
	for (const [column, key] of Object.entries(SCOPE_COLUMNS)) {
		if (knownColumns.has(column) && row[column] !== scope[key]) {
			throw new Error(
				`TenantStore import: ${tableName}.${column} is outside this workspace`,
			);
		}
	}
	return {
		query: `INSERT INTO "${tableName}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		values: columns.map((column) => row[column] ?? null),
	};
}
