import { call } from "@orpc/server";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import {
	createImportedWorkItems,
	createWorkItem,
	WorkItemSourceIntentConflictError,
} from "@tedix/db/queries/work-items/work-item-create";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import {
	assertValidWorkItemProject,
	resolveWorkItemPurpose,
	WorkItemProjectError,
} from "@tedix/db/queries/work-items/purpose";
import {
	archiveEmptyTaskImportProject,
	findTasksBySourceKeys,
	hasOpenImportGroups,
	listTaskImports,
	readTaskImport,
	releaseImportedTaskKeys,
} from "@tedix/db/queries/work-items/task-imports";
import { getWorkItemsByIds } from "@tedix/db/queries/work-items/work-item-reads";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { taskImportProjectId } from "../../keyed-create";
import { requireOrgId } from "../../org-scope";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import { verifiedActiveWorkActor } from "../work-items-principal";
import { requireTaskWorkspace } from "./task-workspace";
import { workspaceTaskIntentPrefix } from "@tedix/api-contract/utils/workspace-task-intent";
import { assertActiveWorkItemOwner } from "./access-guards";
import {
	defaultAccountableOwner,
	workItemCreationActor,
} from "./creation-actor";
import { cliLedgerOs, factoryOs } from "./work-authorization";
import {
	rethrowWorkItemPurposeError,
	rethrowWorkItemWriteError,
} from "./work-item-errors";

const RECENT_IMPORTS = 10;

async function digest(key: string): Promise<string> {
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(key),
	);
	return [...new Uint8Array(hash)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

/** One key per row for the whole organization, whichever project it is in. */
const sourceKey = async (key: string) => `task-import:${await digest(key)}`;

/** A workspace finds its own tasks by the start of this key. */
const workspaceKey = async (workspaceId: string, key: string) =>
	`${workspaceTaskIntentPrefix(workspaceId)}import-${await digest(key)}`;

/** Who imports, and whether that alone decides that the tasks are wanted. */
async function importer(context: BaseContext) {
	const orgId = requireOrgId(context);
	const actor =
		(await workItemCreationActor(context, orgId)) ??
		(await verifiedActiveWorkActor(context, orgId));
	if (actor.type !== "user") return { orgId, actor, decides: false };
	const { role } = await verifiedActiveUserMembership(context, orgId);
	if (!["owner", "admin", "member"].includes(role))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Bringing in tasks requires a member role",
		);
	return { orgId, actor, decides: role === "owner" || role === "admin" };
}

export const importTasksProcedure = factoryOs.importTasks.handler(
	async ({ input, context }) => {
		const { orgId, actor, decides } = await importer(context);
		const { importId, projectId, workspaceId, sourceDocumentId, matchPreview } =
			input;
		if (
			input.tasks.some(
				({ comments }) => comments && containsCardSecret(comments),
			)
		)
			throw createError(ErrorCodes.BAD_REQUEST, CARD_SECRET_MESSAGE);
		if (
			input.tasks.some(({ ownerId }) => ownerId === null) &&
			(!sourceDocumentId || actor.type !== "user")
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a person can leave a document task unassigned",
			);
		if (sourceDocumentId) {
			const { outputsGet } = await import("../os-output-reads");
			const { output } = await call(
				outputsGet,
				{ outputId: sourceDocumentId },
				{ context },
			);
			if (output.kind !== "document")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The source must be a document",
				);
		}
		// People review document tasks as proposals, including who will own them.
		const accepted = decides && !sourceDocumentId;
		if (workspaceId) await requireTaskWorkspace(context, orgId, workspaceId);
		const db = context.db;
		const groupIds = new Set(
			input.tasks.flatMap(({ groupId }) => (groupId ? [groupId] : [])),
		);
		if (groupIds.size) {
			if (actor.type === "user" && !decides)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an owner or admin can map imported tasks to Work groups",
				);
			if (!projectId)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose a project to map tasks to a Work group",
				);
			if (!(await hasOpenImportGroups(db, { orgId, projectId, groupIds })))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose an open Work group in the destination project",
				);
		}
		const answers = await defaultAccountableOwner(context, orgId, actor);
		// These are tasks for people, so an agent has to name them.
		const owner = answers?.type === "user" ? answers.id : undefined;
		const owners = new Set(
			input.tasks.flatMap(({ ownerId }) => (ownerId ? [ownerId] : [])),
		);
		for (const id of owners)
			await assertActiveWorkItemOwner(db, orgId, "user", id);
		if (!owner && input.tasks.some(({ ownerId }) => ownerId === undefined))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Name the member who does each task",
			);
		try {
			const project = projectId
				? await assertValidWorkItemProject(db, { orgId, projectId })
				: null;
			const now = new Date().toISOString();
			const purpose = await resolveWorkItemPurpose(db, {
				orgId,
				now,
				workClass: workspaceId ? "maintenance" : undefined,
				project,
			});
			const rows = await Promise.all(
				input.tasks.map(async (task) => ({
					task,
					key: await (workspaceId
						? workspaceKey(workspaceId, task.key)
						: sourceKey(task.key)),
				})),
			);
			const readKnown = () =>
				findTasksBySourceKeys(
					db,
					orgId,
					rows.map(({ key }) => key),
				);
			let known = await readKnown();
			const accept = async (item: WorkItem) => {
				if (!accepted || item.disposition !== "proposed") return;
				await acceptWorkItem(db, {
					orgId,
					workItemId: item.id,
					acceptanceContract: { version: 1, doneLooksLike: item.title },
					actor,
					expectedWorkItemVersion: item.version,
					applyHumanAcceptanceDefaults: true,
					imported: true,
				});
			};
			const taskToCreate = (
				{ task, key }: (typeof rows)[number],
				id: string = crypto.randomUUID(),
			) => ({
				id,
				orgId,
				createdBy: actor,
				title: task.title,
				description: task.description,
				priority: task.priority,
				accountableOwnerType:
					task.ownerId === null ? undefined : ("user" as const),
				accountableOwnerId:
					task.ownerId === undefined ? owner : (task.ownerId ?? undefined),
				sourceDocumentId,
				objectiveId: purpose.objectiveId ?? undefined,
				workClass: purpose.workClass,
				purposeExceptionExpiresAt:
					purpose.purposeExceptionExpiresAt ?? undefined,
				projectId,
				workspaceId,
				executorType: "human" as const,
				executorId: "human",
				sourceIntentId: key,
				dueDate: task.dueDate,
				startAt: task.startDate && `${task.startDate}T00:00:00.000Z`,
				importHistory: { groupId: task.groupId, comments: task.comments },
				provenance: {
					source: "task-import",
					importId,
					importName: input.name,
					importedBy: actor.id,
				},
				createdAt: new Date().toISOString(),
			});
			if (matchPreview) {
				const conflict = () =>
					createError(
						ErrorCodes.CONFLICT,
						"Another import added tasks from this preview. Check the updated list before adding tasks.",
					);
				const belongsHere = (row: {
					importId: string | null;
					projectId: string | null;
				}) =>
					row.importId === importId && row.projectId === (projectId ?? null);
				if ([...known.values()].some((row) => !belongsHere(row)))
					throw conflict();
				const missing = rows
					.filter(({ key }) => !known.has(key))
					.map((row) => taskToCreate(row));
				try {
					await createImportedWorkItems(db, missing);
					for (const { sourceIntentId, id } of missing) {
						known.set(sourceIntentId, {
							id,
							importId,
							projectId: projectId ?? null,
						});
					}
				} catch (error) {
					if (!(error instanceof WorkItemSourceIntentConflictError))
						throw error;
					// The same submission may have committed on another connection.
					known = await readKnown();
				}
				const results = rows.map(({ key }) => {
					const row = known.get(key);
					if (!row || !belongsHere(row)) throw conflict();
					return { status: "added" as const, workItemId: row.id };
				});
				if (accepted) {
					const items = await getWorkItemsByIds(db, {
						orgId,
						ids: results.map(({ workItemId }) => workItemId),
					});
					for (const item of items) await accept(item);
				}
				return { results, accepted };
			}
			const results: {
				status: "added" | "already_here";
				workItemId: string;
			}[] = [];
			for (const { task, key } of rows) {
				const before = known.get(key);
				if (before) {
					// The same call sent again after it was cut off half way.
					const resumed = before.importId === importId;
					if (resumed && accepted) {
						const [item] = await getWorkItemsByIds(db, {
							orgId,
							ids: [before.id],
						});
						if (item) await accept(item);
					}
					results.push({
						status: resumed ? "added" : "already_here",
						workItemId: before.id,
					});
					continue;
				}
				const id = crypto.randomUUID();
				try {
					const item = await createWorkItem(
						db,
						taskToCreate({ task, key }, id),
					);
					known.set(key, { id, importId, projectId: projectId ?? null });
					await accept(item);
					results.push({ status: "added", workItemId: id });
				} catch (error) {
					if (!(error instanceof WorkItemSourceIntentConflictError))
						throw error;
					// Somebody else brought the same task in at the same moment.
					const winner = (await findTasksBySourceKeys(db, orgId, [key])).get(
						key,
					);
					if (!winner) throw error;
					results.push({ status: "already_here", workItemId: winner.id });
				}
			}
			return { results, accepted };
		} catch (error) {
			if (error instanceof WorkItemProjectError)
				throw createError(ErrorCodes.NOT_FOUND, "Project not found");
			rethrowWorkItemPurposeError(error);
			rethrowWorkItemWriteError(error);
		}
	},
);

export const findImportedTasksProcedure = cliLedgerOs.findImportedTasks.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const keys = await Promise.all(
			input.keys.map(async (key) => [key, await sourceKey(key)] as const),
		);
		const known = await findTasksBySourceKeys(
			context.db,
			orgId,
			keys.map(([, source]) => source),
		);
		return {
			known: keys.flatMap(([key, source]) => {
				const row = known.get(source);
				return row && row.importId !== input.importId ? [key] : [];
			}),
		};
	},
);

export const listTaskImportsProcedure = cliLedgerOs.listTaskImports.handler(
	async ({ context }) => {
		const { orgId, actor, decides } = await importer(context);
		return {
			imports: await listTaskImports(context.db, {
				orgId,
				importedBy: decides ? undefined : actor.id,
				limit: RECENT_IMPORTS,
			}),
		};
	},
);

export const undoTaskImportProcedure = factoryOs.undoTaskImport.handler(
	async ({ input, context }) => {
		const { orgId, actor, decides } = await importer(context);
		// Without the right to decide, only own open proposals can go back.
		const scope = {
			orgId,
			importId: input.importId,
			proposedOnly: !decides,
		};
		const { tasks } = await readTaskImport(context.db, scope);
		const undone: string[] = [];
		for (const task of tasks) {
			try {
				await cancelWorkItem(context.db, {
					orgId,
					workItemId: task.id,
					actor,
					reason: "The import was undone",
					expectedWorkItemVersion: task.version,
					creatorWithdrawal: !decides,
					imported: true,
				});
				undone.push(task.id);
			} catch (error) {
				// Somebody changed it in the meantime; the next call looks again.
				if (!(error instanceof WorkFactoryError)) throw error;
			}
		}
		await releaseImportedTaskKeys(context.db, { orgId, ids: undone });
		const after = await readTaskImport(context.db, scope);
		// Nothing more to do for this caller: what is left stays.
		const stuck = undone.length === 0;
		const archived =
			decides && after.open === 0 && after.kept === 0
				? await archiveEmptyTaskImportProject(context.db, {
						orgId,
						importId: input.importId,
						projectId: await taskImportProjectId(orgId, input.importId),
					})
				: undefined;
		return {
			...(archived ? { archivedProjectName: archived.name } : {}),
			undone: undone.length,
			remaining: stuck ? 0 : after.open,
			kept: after.kept + (stuck ? after.open : 0),
		};
	},
);
