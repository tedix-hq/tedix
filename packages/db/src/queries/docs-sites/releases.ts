import { and, desc, eq, getColumns, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DbQueryClient } from "../../query-client";
import type { DocsRelease, DocsSite } from "../../schema/docs-sites";
import { docsReleases, docsSites } from "../../schema-pg/tables/cms";
import { getDocsBuild } from "./builds";
import { docsSiteColumns, getDocsSiteById } from "./sites";
import { docsNow } from "./clock";

const { releaseOrder, ...docsReleaseColumns } = getColumns(docsReleases);

function pgRow(
	alias: string,
	columns: typeof docsSiteColumns | typeof docsReleaseColumns,
) {
	return sql`jsonb_build_object(${sql.join(
		Object.entries(columns).flatMap(([key, column]) => [
			sql`${key}::text`,
			sql`${sql.identifier(alias)}.${sql.identifier(column.name)}`,
		]),
		sql`, `,
	)})`;
}

interface DocsActorParams {
	type: string;
	id: string;
	sessionId: string | null;
}

export interface DocsReleaseGuard {
	sourceRevision: string;
	previousBuildId: string;
	previousReleaseId: string;
	canonicalUrl: string;
	repositoryUrl: string;
	contentRoot: string;
	accessMode: DocsSite["accessMode"];
}

export interface ActivateDocsBuildParams {
	buildId: string;
	orgSlug: string;
	siteId: string;
	action: DocsRelease["action"];
	actor: DocsActorParams;
	guard?: DocsReleaseGuard;
	firstPublication?: Pick<
		DocsSite,
		"repositoryUrl" | "branch" | "contentRoot" | "accessMode"
	>;
}

export interface ActivateDocsBuildResult {
	site: DocsSite;
	release: DocsRelease;
}

export function listDocsReleases(
	db: DbQueryClient,
	siteId: string,
): Promise<DocsRelease[]> {
	return db
		.select(docsReleaseColumns)
		.from(docsReleases)
		.where(eq(docsReleases.siteId, siteId))
		.orderBy(desc(docsReleases.createdAt), desc(releaseOrder))
		.limit(50);
}

export async function activateDocsBuild(
	db: DbQueryClient,
	params: ActivateDocsBuildParams,
): Promise<ActivateDocsBuildResult> {
	const site = await getDocsSiteById(db, params.siteId);
	if (!site || site.orgSlug !== params.orgSlug) {
		throw new Error("Documentation site not found");
	}
	if (site.activeBuildId === params.buildId) {
		throw new Error("Documentation build is already active");
	}
	const build = await getDocsBuild(db, params.buildId);
	if (!build || build.siteId !== params.siteId || build.status !== "complete") {
		throw new Error("Completed documentation build not found");
	}

	const { guard, firstPublication } = params;
	if (
		guard &&
		(params.action !== "publish" ||
			site.activeBuildId !== guard.previousBuildId ||
			build.sourceBranch !== "main" ||
			build.sourceRevision !== guard.sourceRevision ||
			build.proposalId ||
			build.phase !== "ready" ||
			!build.manifestKey ||
			build.requestedByType !== params.actor.type ||
			build.requestedById !== params.actor.id)
	) {
		throw new Error("Documentation build does not match its delegated release");
	}

	const activationScope = and(
		eq(docsSites.id, params.siteId),
		eq(docsSites.orgSlug, params.orgSlug),
		sql`${docsSites.activeBuildId} IS NOT DISTINCT FROM ${site.activeBuildId}`,
		firstPublication &&
			and(
				isNull(docsSites.activeBuildId),
				eq(docsSites.status, "active"),
				eq(docsSites.sourceProvider, "github"),
				eq(docsSites.sourceAuthMode, "connection"),
				eq(docsSites.repositoryUrl, firstPublication.repositoryUrl ?? ""),
				eq(docsSites.branch, firstPublication.branch),
				eq(docsSites.contentRoot, firstPublication.contentRoot),
				eq(docsSites.accessMode, firstPublication.accessMode),
			),
		guard &&
			and(
				// A source-row CAS is rechecked after a row-lock wait;
				// a latest-receipt subquery alone can retain its old snapshot.
				eq(docsSites.activeReleaseId, guard.previousReleaseId),
				eq(docsSites.canonicalUrl, guard.canonicalUrl),
				eq(docsSites.status, "active"),
				eq(docsSites.accessMode, guard.accessMode),
				eq(docsSites.sourceProvider, "github"),
				eq(docsSites.sourceAuthMode, "public"),
				eq(docsSites.repositoryUrl, guard.repositoryUrl),
				eq(docsSites.branch, "main"),
				eq(docsSites.contentRoot, guard.contentRoot),
				sql`(${db
					.select({
						id: sql`case when ${docsReleases.action} = 'publish' then ${docsReleases.id} end`,
					})
					.from(docsReleases)
					.where(eq(docsReleases.siteId, params.siteId))
					.orderBy(desc(docsReleases.createdAt), desc(releaseOrder))
					.limit(1)}) = ${guard.previousReleaseId}`,
			),
	);
	const releaseValues = {
		siteId: sql<string>`${params.siteId}`.as("site_id"),
		buildId: sql<string>`${params.buildId}`.as("build_id"),
		previousBuildId: sql<string | null>`${site.activeBuildId}`.as(
			"previous_build_id",
		),
		action: sql<DocsRelease["action"]>`${params.action}`.as("action"),
		actorType: sql<string>`${params.actor.type}`.as("actor_type"),
		actorId: sql<string>`${params.actor.id}`.as("actor_id"),
		actorSessionId: sql<string | null>`${params.actor.sessionId}`.as(
			"actor_session_id",
		),
		createdAt: sql<string>`${docsNow}`.as("created_at"),
	};

	// The shared D1 type omits data-modifying CTEs supported by the Postgres drivers.
	const pgDb = db as unknown as PostgresJsDatabase;
	// Consume exactly the CAS-returned row; no connection-local changes() or
	// later snapshot can create a receipt for another activation.
	const activated = pgDb.$with("activated").as(
		pgDb
			.update(docsSites)
			.set({ activeBuildId: params.buildId, updatedAt: docsNow })
			.where(activationScope)
			.returning({
				...docsSiteColumns,
				receiptId: sql<string>`${docsSites.activeReleaseId}`.as("receipt_id"),
			}),
	);
	const recorded = pgDb.$with("recorded").as(
		pgDb
			.insert(docsReleases)
			.select(
				pgDb
					.select({ id: activated.receiptId, ...releaseValues })
					.from(activated),
			)
			.returning(docsReleaseColumns),
	);
	const [result] = await pgDb
		.with(activated, recorded)
		.select({
			site: sql<DocsSite>`${pgRow("activated", docsSiteColumns)}`.as("site"),
			release: sql<DocsRelease>`${pgRow("recorded", docsReleaseColumns)}`.as(
				"release",
			),
		})
		.from(activated)
		.innerJoin(recorded, sql`true`);
	if (!result)
		throw new Error("Documentation release lost a concurrent activation race");
	return result;
}
