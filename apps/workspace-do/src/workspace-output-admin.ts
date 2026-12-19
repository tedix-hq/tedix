import {
	checkGadgetExecutionReceiptPilot,
	copyGadgetExecutionBody,
	gadgetExecutionOutputKey,
	readGadgetExecutionBody,
} from "./gadget-execution-archive";
import { checkGadgetStatePilot } from "./gadget-state-pilot";
import {
	workspaceRecoveryScope,
	type WorkspaceRecoveryDrillPhase,
} from "./workspace-recovery-scope";
import {
	readCurrentWorkspaceOutput,
	type WorkspaceCurrentOutput,
} from "./app-output-read";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	buildRestoreWorkspaceSkillCollaborationStatements,
	compareWorkspaceSkillCollaboration,
	executeWorkspaceSkillCollaboration,
	importWorkspaceSkillCollaboration,
	readWorkspaceSkillCollaborationOwner,
	readWorkspaceSkillCollaborationSource,
	SkillCollaborationPilotLimitError,
	type SkillCollaborationOperation,
	type SkillCollaborationQuery,
	type SkillCollaborationResult,
	type SkillCollaborationTableParity,
} from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";
import { executeOutputQuery } from "@tedix/db/queries/durable-sqlite/output-rpc";
import { initializeWorkspaceDirectory } from "@tedix/db/queries/durable-sqlite/os-outputs";
import { getScopedOsShareLink } from "@tedix/db/queries/os-shares";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	ensureOsWorkspaceResource,
	findOsWorkspaceTenantResource,
} from "@tedix/db/queries/os-workspaces/resources";
import {
	type TenantStoreImportBatch,
	type TenantStoreImportResult,
	type TenantStoreImportRow,
} from "@tedix/db/tenant-store/store";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import type { SqlEventLedger } from "./event-ledger";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";
import type { createWorkspaceOutputQuery } from "./workspace-output-query";

const SKILL_COLLABORATION_OWNER = "workspace-skill-collaboration-owner";
/** Set by a verified restore; blocks automatic cutover until an operator imports again. */
const SKILL_COLLABORATION_RESTORED = "workspace-skill-collaboration-restored";

export type SkillCollaborationMoveAction = "parity" | "import" | "restore";

export interface SkillCollaborationMoveReport extends WorkspaceScope {
	authority: "core" | "owner" | "restored";
	parity: boolean;
	tables: SkillCollaborationTableParity[];
}

export type SkillCollaborationWorkspaceParity =
	| ({ status: "compared" } & SkillCollaborationMoveReport)
	| (WorkspaceScope & {
			status: "workspace_missing" | "row_limit_exceeded" | "unavailable";
	  });

/** The pilot names one `organization/workspace`, or one organization for all its workspaces. */
export function skillCollaborationPilotSelected(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
): boolean {
	const pilot = env.WORKSPACE_SKILL_COLLABORATION_PILOT;
	return (
		pilot === scope.organizationId ||
		pilot === `${scope.organizationId}/${scope.workspaceId}`
	);
}

export interface WorkspaceOutputAdminDeps {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	store: WorkspaceStorage;
	events: SqlEventLedger;
	db: TenantStoreDb;
	bindScope(scope: WorkspaceScope): unknown;
	importRowsSync(
		scope: WorkspaceScope,
		batch: TenantStoreImportBatch,
	): TenantStoreImportResult;
	projection: ReturnType<typeof createWorkspaceOutputProjection>;
	outputQuery: ReturnType<typeof createWorkspaceOutputQuery>;
}

/** Operator and rehearsal entry points over the workspace's output store. */
export class WorkspaceOutputAdmin {
	readonly #d: WorkspaceOutputAdminDeps;

	constructor(deps: WorkspaceOutputAdminDeps) {
		this.#d = deps;
	}

	#ownsOutputs(): boolean {
		return this.#d.store.get("output-authority") === "object";
	}

	/** Set when the store's workspace directory was initialized; it then owns its files. */
	async initializeOutputs(scope: WorkspaceScope): Promise<void> {
		if (this.#ownsOutputs()) return;
		await this.#d.projection.serializeOutput(async () => {
			if (this.#ownsOutputs()) return;
			const workspace = await getOsWorkspace(coreQueryDb(this.#d.env), scope);
			if (!workspace) throw new Error("Workspace directory is missing");
			this.#d.ctx.storage.transactionSync(() => {
				initializeWorkspaceDirectory(this.#d.db, workspace);
				this.#d.store.put("output-authority", "object");
			});
		});
	}

	/**
	 * Local demo only: seed files and fill in missing resource bindings.
	 * A restart keeps edits made in the demo.
	 */
	async seedLocalDemo(
		scope: WorkspaceScope,
		tables: Record<string, TenantStoreImportRow[]>,
	): Promise<{ seeded: boolean }> {
		const { env, ctx, projection, db } = this.#d;
		return withWorkspaceCoreStore(env, ctx, async () => {
			if (env.ENVIRONMENT !== "development")
				throw new Error("Demo seeding runs only in local development");
			this.#d.bindScope(scope);
			const seeded = !this.#ownsOutputs();
			await this.initializeOutputs(scope);
			const outputIds = (tables.os_outputs ?? []).map((row) => String(row.id));
			await projection.writeOutputs(async () => {
				if (seeded) {
					ctx.storage.transactionSync(() => {
						for (const [table, rows] of Object.entries(tables))
							this.#d.importRowsSync(scope, {
								batchId: `local-demo:${table}`,
								table,
								rows,
							});
					});
					for (const outputId of outputIds)
						await projection.markOutputPending(scope, outputId);
				}

				const owner = db;
				const core = coreQueryDb(env);
				for (const outputId of outputIds) {
					const output = await executeOutputQuery(owner, scope, {
						op: "get",
						outputId,
					});
					if (output?.status !== "active") continue;
					// Keep the D1 seed's resource identity and slot in the store
					// that editor attachment reads.
					const resource = await findOsWorkspaceTenantResource(core, {
						...scope,
						providerId: "tedix",
						resourceType: "output",
						providerResourceId: outputId,
					});
					if (resource) await ensureOsWorkspaceResource(owner, resource);
				}
			});
			if (seeded)
				await projection.serializePublish(() =>
					projection.flushOutputProjections(outputIds),
				);
			return { seeded };
		});
	}

	async rehearseStorageRecovery(
		scope: WorkspaceScope,
		phase: WorkspaceRecoveryDrillPhase,
		agentId: string,
		drillId: string,
	) {
		const { env, ctx, events, projection, db } = this.#d;
		return withWorkspaceCoreStore(env, ctx, async () => {
			const { runWorkspaceRecoveryDrill } =
				await import("./workspace-recovery-drill");
			const fixture = await workspaceRecoveryScope(
				scope.organizationId,
				agentId,
				drillId,
			);
			if (scope.workspaceId !== fixture.workspaceId) {
				throw new Error("Recovery drill requires a reserved fixture");
			}
			this.#d.bindScope(scope);
			return runWorkspaceRecoveryDrill({
				ctx,
				db,
				env,
				scope,
				phase,
				agentId,
				copyExecution: (id, output) =>
					this.copyGadgetExecutionOutput(scope, id, output),
				readExecution: (id, sha256) =>
					this.readGadgetExecutionOutput(scope, id, sha256),
				readChangeHints: (target, after) => {
					this.#d.bindScope(target);
					return events.changeHints(after);
				},
				replayChangeHints: (expectedHead, hints) =>
					events.replayChangeHints(expectedHead, hints),
				pilotExecutionReceipt: (phase, gadgetId, executionId) =>
					projection.writeOutputs(() =>
						checkGadgetExecutionReceiptPilot({
							storage: ctx.storage,
							db: coreQueryDb(env),
							bucket: env.R2_BUCKET,
							scope,
							phase,
							gadgetId,
							executionId,
							environment: env.ENVIRONMENT,
						}),
					),
				pilotGadgetState: (phase, gadgetId) =>
					projection.writeOutputs(() =>
						checkGadgetStatePilot({
							storage: ctx.storage,
							scope,
							phase,
							gadgetId,
						}),
					),
				restart: () => ctx.abort(),
			});
		});
	}

	async copyGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string,
	) {
		this.#d.bindScope(scope);
		const { sha256, bytes } = await copyGadgetExecutionBody(
			this.#d.env.R2_BUCKET,
			scope,
			executionId,
			output,
		);
		this.#d.store.put(
			`gadget-execution-output:${executionId}:${sha256}`,
			gadgetExecutionOutputKey(scope, executionId, sha256),
		);
		return {
			executionId,
			sha256,
			bytes,
		};
	}

	async readGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		sha256: string,
	) {
		this.#d.bindScope(scope);
		return readGadgetExecutionBody(
			this.#d.env.R2_BUCKET,
			scope,
			executionId,
			sha256,
		);
	}

	async workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: WorkspaceScope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>> {
		const { env, ctx, store, projection, db } = this.#d;
		return withWorkspaceCoreStore<SkillCollaborationResult<K>>(
			env,
			ctx,
			async () => {
				this.#d.bindScope(scope);
				await this.initializeOutputs(scope);
				return projection.writeOutputs(async () => {
					const owner = db;
					const source = coreQueryDb(env);
					const operation = query as SkillCollaborationQuery;
					if (
						operation.operation === "setShareGrants" &&
						operation.grants.length
					) {
						const link = await getScopedOsShareLink(source, operation.params);
						if (
							!link ||
							link.revokedAt ||
							link.disabledAt ||
							link.resourceType !== "gadget" ||
							link.resourceId !== operation.params.gadgetId ||
							link.role !== "use" ||
							link.access !== "anyone_with_link" ||
							link.policyMaxRole === "viewer" ||
							(link.expiresAt && Date.parse(link.expiresAt) <= Date.now())
						)
							throw new Error(
								"Share link is no longer eligible for skill reads",
							);
					}
					const authorityKey = SKILL_COLLABORATION_OWNER;
					if (store.get(authorityKey))
						return executeWorkspaceSkillCollaboration<K>(owner, scope, query);

					if (
						store.get(SKILL_COLLABORATION_RESTORED) ||
						!skillCollaborationPilotSelected(env, scope)
					)
						return executeWorkspaceSkillCollaboration<K>(source, scope, query);

					const snapshot = await readWorkspaceSkillCollaborationSource(
						source,
						scope,
					);
					ctx.storage.transactionSync(() => {
						importWorkspaceSkillCollaboration(owner, snapshot);
						store.put(authorityKey, true);
					});
					return executeWorkspaceSkillCollaboration<K>(owner, scope, query);
				});
			},
		);
	}

	#skillCollaborationAuthority(): SkillCollaborationMoveReport["authority"] {
		const { store } = this.#d;
		if (store.get(SKILL_COLLABORATION_OWNER)) return "owner";
		return store.get(SKILL_COLLABORATION_RESTORED) ? "restored" : "core";
	}

	/** Scope was checked without binding by the object RPC. */
	async reportWorkspaceSkillCollaborationParity(
		scope: WorkspaceScope,
	): Promise<SkillCollaborationWorkspaceParity> {
		const { env, ctx, projection, db } = this.#d;
		try {
			return await withWorkspaceCoreStore(env, ctx, () =>
				projection.serializeOutput<SkillCollaborationWorkspaceParity>(
					async () => {
						const source = coreQueryDb(env);
						if (!(await getOsWorkspace(source, scope)))
							return { ...scope, status: "workspace_missing" };
						const tables = await compareWorkspaceSkillCollaboration(
							await readWorkspaceSkillCollaborationSource(source, scope),
							readWorkspaceSkillCollaborationOwner(db, scope, "pilot-report"),
						);
						return {
							...scope,
							status: "compared",
							authority: this.#skillCollaborationAuthority(),
							parity: tables.every((table) => table.match),
							tables,
						};
					},
				),
			);
		} catch (error) {
			// Keep database errors, including query arguments, inside the store.
			return {
				...scope,
				status:
					error instanceof SkillCollaborationPilotLimitError
						? "row_limit_exceeded"
						: "unavailable",
			};
		}
	}

	/**
	 * Operator port for the skill collaboration pilot. `parity` compares core
	 * with the owner store per table; `import` copies core rows in and makes
	 * the owner authoritative; `restore` copies owner rows back to core and
	 * returns authority to core only when parity then matches. Owner rows are
	 * kept, and nothing in core is deleted.
	 */
	async moveWorkspaceSkillCollaboration(
		scope: WorkspaceScope,
		action: SkillCollaborationMoveAction,
		operatorId: string,
	): Promise<SkillCollaborationMoveReport> {
		const { env, ctx, store, projection, db } = this.#d;
		if (!operatorId.trim())
			throw new Error("A skill collaboration move names its operator");
		return withWorkspaceCoreStore(env, ctx, async () => {
			this.#d.bindScope(scope);
			if (action === "import") await this.initializeOutputs(scope);
			const run =
				action === "import"
					? projection.writeOutputs
					: projection.serializeOutput;
			return run(async () => {
				const source = coreQueryDb(env);
				const authority = () => this.#skillCollaborationAuthority();
				const report = async () => {
					const tables = await compareWorkspaceSkillCollaboration(
						await readWorkspaceSkillCollaborationSource(source, scope),
						readWorkspaceSkillCollaborationOwner(db, scope),
					);
					return {
						...scope,
						authority: authority(),
						parity: tables.every((t) => t.match),
						tables,
					};
				};
				if (action === "import" && authority() !== "owner") {
					if (!skillCollaborationPilotSelected(env, scope))
						throw new Error(
							"This workspace is not selected for the skill collaboration pilot",
						);
					const snapshot = await readWorkspaceSkillCollaborationSource(
						source,
						scope,
					);
					ctx.storage.transactionSync(() => {
						importWorkspaceSkillCollaboration(db, snapshot);
						store.put(SKILL_COLLABORATION_OWNER, true);
						store.delete(SKILL_COLLABORATION_RESTORED);
					});
				}
				if (action === "restore" && authority() === "owner") {
					const statements = buildRestoreWorkspaceSkillCollaborationStatements(
						source,
						readWorkspaceSkillCollaborationOwner(db, scope),
					);
					const [first, ...rest] = statements;
					if (first) await source.batch([first, ...rest]);
					const checked = await report();
					if (!checked.parity) return checked;
					ctx.storage.transactionSync(() => {
						store.delete(SKILL_COLLABORATION_OWNER);
						store.put(SKILL_COLLABORATION_RESTORED, {
							operatorId,
							restoredAt: new Date().toISOString(),
							tables: checked.tables,
						});
					});
				}
				return report();
			});
		});
	}

	/**
	 * A workspace app capability's current-revision read with its stored body
	 * verified and hydrated beside the object, so the app host does not relay
	 * the same composition through the API. Read-only; the caller authorizes.
	 */
	async readCurrentWorkspaceOutput(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<WorkspaceCurrentOutput | undefined> {
		const { env, ctx, db, outputQuery } = this.#d;
		return withWorkspaceCoreStore(env, ctx, async () => {
			this.#d.bindScope(scope);
			await this.initializeOutputs(scope);
			return readCurrentWorkspaceOutput(
				{
					tenant: db,
					bucket: env.R2_BUCKET,
					rebody: (input) =>
						outputQuery.outputQuery(scope, { op: "rebody", ...input }),
				},
				scope,
				outputId,
			);
		});
	}
}
