import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	compareWorkspaceSkillCollaboration,
	executeWorkspaceSkillCollaboration,
	importWorkspaceSkillCollaboration,
	readWorkspaceSkillCollaborationOwner,
} from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";
import { getScopedOsShareLink } from "@tedix/db/queries/os-shares";
import {
	buildRestoreWorkspaceSkillCollaborationStatements,
	executeCoreSkillCollaboration,
	readWorkspaceSkillCollaborationSource,
} from "@tedix/db/queries/os-workspaces/skill-collaboration";
import {
	SkillCollaborationPilotLimitError,
	type SkillCollaborationOperation,
	type SkillCollaborationQuery,
	type SkillCollaborationResult,
} from "@tedix/db/queries/os-workspaces/skill-collaboration-rpc";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";
import {
	skillCollaborationMoveReport,
	skillCollaborationPilotSelected,
	type SkillCollaborationMoveAction,
	type SkillCollaborationMoveReport,
	type SkillCollaborationWorkspaceParity,
} from "./workspace-skill-collaboration-parity";

const SKILL_COLLABORATION_OWNER = "workspace-skill-collaboration-owner";
/** Set by a verified restore; blocks automatic cutover until an operator imports again. */
const SKILL_COLLABORATION_RESTORED = "workspace-skill-collaboration-restored";

interface SkillCollaborationAdminDeps {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	store: WorkspaceStorage;
	db: TenantStoreDb;
	bindScope(scope: WorkspaceScope): unknown;
	initializeOutputs(scope: WorkspaceScope): Promise<void>;
	projection: Pick<
		ReturnType<typeof createWorkspaceOutputProjection>,
		"serializeOutput" | "writeOutputs"
	>;
}

export class WorkspaceSkillCollaborationAdmin {
	readonly #d: SkillCollaborationAdminDeps;

	constructor(deps: SkillCollaborationAdminDeps) {
		this.#d = deps;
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
				await this.#d.initializeOutputs(scope);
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
					if (store.get(SKILL_COLLABORATION_OWNER))
						return executeWorkspaceSkillCollaboration<K>(owner, scope, query);

					if (
						store.get(SKILL_COLLABORATION_RESTORED) ||
						!skillCollaborationPilotSelected(env, scope)
					)
						return executeCoreSkillCollaboration<K>(source, scope, query);

					const snapshot = await readWorkspaceSkillCollaborationSource(
						source,
						scope,
					);
					ctx.storage.transactionSync(() => {
						importWorkspaceSkillCollaboration(owner, snapshot);
						store.put(SKILL_COLLABORATION_OWNER, true);
					});
					return executeWorkspaceSkillCollaboration<K>(owner, scope, query);
				});
			},
		);
	}

	#authority(): SkillCollaborationMoveReport["authority"] {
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
							...skillCollaborationMoveReport(scope, this.#authority(), tables),
							status: "compared",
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
			if (action === "import") await this.#d.initializeOutputs(scope);
			const run =
				action === "import"
					? projection.writeOutputs
					: projection.serializeOutput;
			return run(async () => {
				const source = coreQueryDb(env);
				const report = async () => {
					const tables = await compareWorkspaceSkillCollaboration(
						await readWorkspaceSkillCollaborationSource(source, scope),
						readWorkspaceSkillCollaborationOwner(db, scope),
					);
					return skillCollaborationMoveReport(scope, this.#authority(), tables);
				};
				if (action === "import" && this.#authority() !== "owner") {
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
				if (action === "restore" && this.#authority() === "owner") {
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
}
