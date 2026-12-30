import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import { and, desc, eq, getColumns, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonRead } from "../../core-store/pg-sql";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import { assertOsGadgetManifestRenders } from "./gadget-manifest-guard";
import { osGadgetHasRuntimeTriggers } from "./gadget-triggers";
import {
	buildEnsureOsGadgetCodeBlobStatement,
	splitOsGadgetCodeRow,
} from "./gadget-code";
import {
	osBlueprintRevisions,
	osBlueprints,
	osGadgetCode,
	osGadgetRevisions,
	osGadgets,
} from "../../schema-pg/tables/os-apps";
import { osWorkspaceResources } from "../../schema-pg/tables/workspaces";

interface WorkspaceAppTemplate {
	blueprint: typeof osBlueprints.$inferInsert;
	blueprintRevision: Omit<typeof osBlueprintRevisions.$inferInsert, "revision">;
	templateVersion: number;
}

interface WorkspaceAppRows {
	gadget: typeof osGadgets.$inferInsert;
	revision: typeof osGadgetRevisions.$inferInsert;
	code: typeof osGadgetCode.$inferInsert;
	resource?: typeof osWorkspaceResources.$inferInsert;
}

export type InstallWorkspaceAppParams = WorkspaceAppRows & WorkspaceAppTemplate;

function templateStatements(db: DbQueryClient, params: WorkspaceAppTemplate) {
	const revision = params.blueprintRevision;
	const sequence = sql<number>`coalesce((select max(${osBlueprintRevisions.revision}) from ${osBlueprintRevisions} where ${osBlueprintRevisions.blueprintId} = ${revision.blueprintId}), 0) + 1`;
	// Bundled versions and user-authored revisions share history, not a sequence.
	const bundledVersion = sql`case when jsonb_typeof(${osBlueprintRevisions.definition}::jsonb #> '{gadgets,0,manifest,config,settings,blueprintVersion}') = 'number'
			and (${osBlueprintRevisions.definition}::jsonb #>> '{gadgets,0,manifest,config,settings,blueprintVersion}') ~ '^-?[0-9]+$'
			then (${osBlueprintRevisions.definition}::jsonb #>> '{gadgets,0,manifest,config,settings,blueprintVersion}')::numeric else 1 end`;
	const priorBundleVersion = sql<number>`coalesce((select max(${bundledVersion}) from ${osBlueprintRevisions} where ${osBlueprintRevisions.organizationId} = ${revision.organizationId} and ${osBlueprintRevisions.blueprintId} = ${revision.blueprintId} and ${osBlueprintRevisions.id} <> ${revision.id}), 0)`;
	const lockQuery = db
		.select({ id: osBlueprints.id })
		.from(osBlueprints)
		.where(
			and(
				eq(osBlueprints.id, revision.blueprintId),
				eq(osBlueprints.organizationId, revision.organizationId),
			),
		);
	return [
		db
			.insert(osBlueprints)
			.values(params.blueprint)
			.onConflictDoNothing({ target: osBlueprints.id }),
		(
			lockQuery as typeof lockQuery & {
				for(strength: "update"): typeof lockQuery;
			}
		).for("update"),
		db
			.insert(osBlueprintRevisions)
			.select(
				db
					.select({
						id: sql<string>`${revision.id}`.as("id"),
						organizationId: sql<string>`${revision.organizationId}`.as(
							"organization_id",
						),
						blueprintId: sql<string>`${revision.blueprintId}`.as(
							"blueprint_id",
						),
						revision: sequence.as("revision"),
						definition: sql<string>`${revision.definition}`.as("definition"),
						createdByKind: sql<string>`${revision.createdByKind}`.as(
							"created_by_kind",
						),
						createdById: sql<string>`${revision.createdById}`.as(
							"created_by_id",
						),
						createdAt:
							sql<string>`${revision.createdAt ?? new Date().toISOString()}`.as(
								"created_at",
							),
						publishedAt: sql<string | null>`${revision.publishedAt ?? null}`.as(
							"published_at",
						),
					})
					.from(osBlueprints)
					.where(
						and(
							eq(osBlueprints.id, revision.blueprintId),
							eq(osBlueprints.organizationId, revision.organizationId),
						),
					),
			)
			.onConflictDoNothing({ target: osBlueprintRevisions.id }),
		db
			.update(osBlueprints)
			.set({
				currentRevisionId: revision.id,
				updatedAt: params.blueprint.updatedAt,
			})
			.where(
				and(
					eq(osBlueprints.organizationId, params.blueprint.organizationId),
					eq(osBlueprints.id, params.blueprint.id),
					sql`${priorBundleVersion} < ${params.templateVersion}`,
				),
			),
	] as const;
}

export async function publishWorkspaceAppTemplate(
	db: DbQueryClient,
	params: WorkspaceAppTemplate,
) {
	await db.batch(templateStatements(db, params));
}

export async function hasPublishedWorkspaceAppTemplateRevision(
	db: DbQueryClient,
	scope: { organizationId: string; blueprintId: string; revisionId: string },
): Promise<boolean> {
	const [row] = await db
		.select({ id: osBlueprintRevisions.id })
		.from(osBlueprintRevisions)
		.where(
			and(
				eq(osBlueprintRevisions.organizationId, scope.organizationId),
				eq(osBlueprintRevisions.blueprintId, scope.blueprintId),
				eq(osBlueprintRevisions.id, scope.revisionId),
				sql`${osBlueprintRevisions.publishedAt} is not null`,
			),
		);
	return row !== undefined;
}

export async function findWorkspaceOutputEditor(
	db: DbQueryClient,
	scope: {
		organizationId: string;
		workspaceId: string;
		blueprintId: string;
		slot: string;
	},
) {
	const [row] = await db
		.select(getColumns(osGadgets))
		.from(osGadgets)
		.innerJoin(
			osBlueprintRevisions,
			and(
				eq(osBlueprintRevisions.id, osGadgets.sourceBlueprintRevisionId),
				eq(osBlueprintRevisions.organizationId, osGadgets.organizationId),
			),
		)
		.innerJoin(
			osGadgetRevisions,
			and(
				eq(osGadgetRevisions.id, osGadgets.currentRevisionId),
				eq(osGadgetRevisions.organizationId, osGadgets.organizationId),
				eq(osGadgetRevisions.gadgetId, osGadgets.id),
			),
		)
		.where(
			and(
				eq(osGadgets.organizationId, scope.organizationId),
				eq(osGadgets.workspaceId, scope.workspaceId),
				eq(osBlueprintRevisions.blueprintId, scope.blueprintId),
				sql`${jsonRead(sql`${osGadgetRevisions.manifest}::jsonb`, ["config", "settings", "slot"])} = ${scope.slot}`,
			),
		)
		.orderBy(desc(osGadgets.updatedAt), osGadgets.id)
		.limit(1);
	return row;
}

/** Pin the template, program and capability together; no output body is copied. */
export async function installWorkspaceApp(
	db: DbQueryClient,
	params:
		| InstallWorkspaceAppParams
		| (WorkspaceAppRows & { blueprint?: never }),
) {
	assertOsGadgetManifestRenders(params.revision.manifest);
	const { blob, code } = await splitOsGadgetCodeRow(params.code);
	const statements = [
		db
			.insert(osGadgets)
			.values({
				...params.gadget,
				hasRuntimeTriggers: osGadgetHasRuntimeTriggers(
					params.revision.manifest,
				),
				hasWorkNavigation: osGadgetHasWorkNavigation(params.revision.manifest),
			})
			.onConflictDoNothing({ target: osGadgets.id })
			.returning(),
		db
			.insert(osGadgetRevisions)
			.values(params.revision)
			.onConflictDoNothing({ target: osGadgetRevisions.id }),
		// The files are stored once per content; this install adds a pointer.
		buildEnsureOsGadgetCodeBlobStatement(db, blob),
		db
			.insert(osGadgetCode)
			.values(code)
			.onConflictDoNothing({ target: osGadgetCode.revisionId }),
		...(params.resource
			? [
					db
						.insert(osWorkspaceResources)
						.values(params.resource)
						.onConflictDoNothing({ target: osWorkspaceResources.id }),
				]
			: []),
	] as const;
	const template = params.blueprint && templateStatements(db, params);
	const [inserted] = template
		? (await db.batch([...template, ...statements]))[template.length]
		: (await db.batch(statements))[0];
	await announceOsWorkspaceChange(db, params.gadget.workspaceId, "files");
	return inserted;
}
