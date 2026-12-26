import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import { and, desc, eq, getColumns, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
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
	osWorkspaceResources,
} from "../../schema-pg/core";

export async function findWorkspaceOutputResource(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string; outputId: string },
) {
	const [row] = await db
		.select()
		.from(osWorkspaceResources)
		.where(
			and(
				eq(osWorkspaceResources.organizationId, scope.organizationId),
				eq(osWorkspaceResources.workspaceId, scope.workspaceId),
				eq(osWorkspaceResources.providerId, "tedix"),
				eq(osWorkspaceResources.resourceType, "output"),
				eq(osWorkspaceResources.providerResourceId, scope.outputId),
				eq(osWorkspaceResources.connectionScope, "tenant"),
			),
		)
		.limit(1);
	return row;
}

export interface InstallWorkspaceAppParams {
	blueprint: typeof osBlueprints.$inferInsert;
	blueprintRevision: Omit<typeof osBlueprintRevisions.$inferInsert, "revision">;
	templateVersion: number;
	gadget: typeof osGadgets.$inferInsert;
	revision: typeof osGadgetRevisions.$inferInsert;
	code: typeof osGadgetCode.$inferInsert;
	resource?: typeof osWorkspaceResources.$inferInsert;
}

type WorkspaceAppTemplate = Pick<
	InstallWorkspaceAppParams,
	"blueprint" | "blueprintRevision" | "templateVersion"
>;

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

export async function linkWorkspaceOutputEditor(
	db: DbQueryClient,
	params: {
		organizationId: string;
		workspaceId: string;
		resourceId: string;
		outputId: string;
		expectedSlot: string;
		expectedGadgetRevisionId: string;
		gadgetId: string;
		kind: string;
		now: string;
	},
) {
	const [row] = await db
		.update(osWorkspaceResources)
		.set({
			metadata: jsonWrite(
				jsonWrite(
					sql`${osWorkspaceResources.metadata}::jsonb`,
					["gadgetId"],
					params.gadgetId,
				),
				["kind"],
				params.kind,
			),
			updatedAt: params.now,
		})
		.where(
			and(
				eq(osWorkspaceResources.organizationId, params.organizationId),
				eq(osWorkspaceResources.workspaceId, params.workspaceId),
				eq(osWorkspaceResources.id, params.resourceId),
				eq(osWorkspaceResources.providerId, "tedix"),
				eq(osWorkspaceResources.resourceType, "output"),
				eq(osWorkspaceResources.providerResourceId, params.outputId),
				eq(osWorkspaceResources.slot, params.expectedSlot),
				eq(osWorkspaceResources.connectionScope, "tenant"),
				eq(osWorkspaceResources.status, "active"),
				sql`exists (select 1 from ${osGadgets} where ${osGadgets.organizationId} = ${params.organizationId} and ${osGadgets.workspaceId} = ${params.workspaceId} and ${osGadgets.id} = ${params.gadgetId} and ${osGadgets.currentRevisionId} = ${params.expectedGadgetRevisionId} and ${osGadgets.status} = 'active')`,
			),
		)
		.returning({ id: osWorkspaceResources.id });
	return row;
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
	params: InstallWorkspaceAppParams,
) {
	assertOsGadgetManifestRenders(params.revision.manifest);
	const { blob, code } = await splitOsGadgetCodeRow(params.code);
	await db.batch([
		...templateStatements(db, params),
		db
			.insert(osGadgets)
			.values({
				...params.gadget,
				hasRuntimeTriggers: osGadgetHasRuntimeTriggers(
					params.revision.manifest,
				),
				hasWorkNavigation: osGadgetHasWorkNavigation(params.revision.manifest),
			})
			.onConflictDoNothing({ target: osGadgets.id }),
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
	]);
	await announceOsWorkspaceChange(db, params.gadget.workspaceId, "files");
}
