/**
 * TenantStore: one SQLite Durable Object per workspace.
 *
 * The object migrates its own database when it wakes, binds itself to the
 * first scope it serves, and rejects any other scope afterwards. Domain RPC
 * methods must validate scope with `bindScope` before touching data.
 */
import { DurableObject } from "cloudflare:workers";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import { eq } from "drizzle-orm";
import {
	drizzle,
	type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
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
import { requireWorkspaceScope, tenantStoreName } from "./router";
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
import {
	buildImportStatements,
	validateImportBatch,
	type TenantStoreDefinition,
	type TenantStoreDescription,
	type TenantStoreIdentity,
	type TenantStoreImportBatch,
	type TenantStoreImportResult,
} from "./import-batch";

export { TENANT_STORE_IMPORT_MAX_ROWS } from "./import-batch";
export type {
	TenantStoreDefinition,
	TenantStoreDescription,
	TenantStoreIdentity,
	TenantStoreImportBatch,
	TenantStoreImportResult,
	TenantStoreImportRow,
} from "./import-batch";

/** Document transfers copy a file and its revisions between workspaces. */
export const tenantStoreDefinition: TenantStoreDefinition = {
	migrations: tenantStoreMigrations,
	importTables: {
		os_outputs: osOutputs,
		os_output_revisions: osOutputRevisions,
	},
};

export class TenantStore<Env = unknown> extends DurableObject<Env> {
	protected readonly db: DrizzleSqliteDODatabase;
	readonly #namespace: Pick<DurableObjectNamespace, "idFromName">;
	readonly #definition: TenantStoreDefinition;

	constructor(
		ctx: DurableObjectState,
		env: Env,
		/** The namespace this object lives in, to check whose object it is. */
		namespace: Pick<DurableObjectNamespace, "idFromName">,
		definition: TenantStoreDefinition = tenantStoreDefinition,
	) {
		super(ctx, env);
		this.#namespace = namespace;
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

	/**
	 * Whether this is the object that `name` addresses. Compares IDs: an object
	 * first opened by its raw ID, as reports do, has no name.
	 */
	private isObjectNamed(name: string): boolean {
		return durableObjectIdFromName(this.#namespace, this.env, name).equals(
			this.ctx.id,
		);
	}

	/**
	 * Whether every owner saved here is the one this object belongs to; null
	 * when none is saved. For reports: it returns no owner and binds nothing.
	 */
	protected servesItsStoredOwner(): boolean | null {
		const workspace = this.db.select().from(tenantStoreIdentity).get();
		const memory = this.db.select().from(memoryStoreIdentity).get();
		if (!workspace && !memory) return null;
		if (workspace && !this.isObjectNamed(tenantStoreName(workspace)))
			return false;
		if (!memory) return true;
		const { organizationId, ownerId } = memory;
		const owner: MemoryOwnerScope =
			memory.kind === "workspace"
				? { kind: "workspace", organizationId, workspaceId: ownerId }
				: memory.kind === "personal"
					? { kind: "personal", organizationId, principalId: ownerId }
					: { kind: "organization", organizationId };
		return this.isObjectNamed(memoryStoreName(owner));
	}

	private bindMemoryOwner(requested: MemoryOwnerScope): MemoryOwnerScope {
		const owner = MemoryOwnerScopeSchema.parse(requested);
		if (!this.isObjectNamed(memoryStoreName(owner)))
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
		const table = validateImportBatch(batch, this.#definition.importTables);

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

		const statements = buildImportStatements(table, bound, batch.rows);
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
		if (!this.isObjectNamed(tenantStoreName(requested)))
			throw new Error("TenantStore scope does not match this object");
		let identity = this.db.select().from(tenantStoreIdentity).get();
		if (
			identity &&
			(identity.organizationId !== requested.organizationId ||
				identity.workspaceId !== requested.workspaceId)
		)
			throw new Error("TenantStore scope does not match this object");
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
}
