import {
	anyIds,
	jsonRead,
	jsonWrite,
	pgTextArray,
} from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { and, eq, sql, type SQL } from "drizzle-orm";
import {
	CORE_COPY_DEPLOY_SURFACE,
	RELEASE_DEPLOY_SURFACES,
	SERVING_REVISION_SURFACES,
	SHIP_WORKFLOW_DEPLOY_SURFACE,
} from "@tedix/api-contract/schemas/work-run-block";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkItem } from "../../schema/work-items";
import { recordObservedWorkDeployments } from "./events";

const independentSurfaces = [
	...RELEASE_DEPLOY_SURFACES,
	"archive-lake",
	CORE_COPY_DEPLOY_SURFACE,
	SHIP_WORKFLOW_DEPLOY_SURFACE,
];
const releaseSurfaceList = sql.join(
	[...independentSurfaces, ...SERVING_REVISION_SURFACES].map(
		(surface) => sql`${surface}`,
	),
	sql`, `,
);

/**
 * Which deploy blockers a deploy of `surface` can end. A Ship deploy ends a
 * wait for any deploy (null). A wait naming a versioned Worker needs proof
 * from its own serving revision; that proof only applies to the named wait.
 */
function deployWaitMatches(
	blockSurface: SQL,
	surface: string,
	servingRevision = false,
): SQL {
	if (SERVING_REVISION_SURFACES.some((name) => name === surface))
		return servingRevision
			? sql`${blockSurface} = ${surface}`
			: sql`${blockSurface} IS NULL`;
	// An opt-in to nightly also accepts the stable build, never the reverse.
	if (surface === "desktop")
		return sql`${blockSurface} IN ('desktop', 'desktop-nightly')`;
	if (surface.endsWith(" cms theme"))
		return sql`lower(${blockSurface}) = ${surface}`;
	// An ops workflow revision can satisfy an unqualified Ship wait. It
	// does not identify the product revision of any named Worker.
	if (surface === SHIP_WORKFLOW_DEPLOY_SURFACE)
		return sql`(${blockSurface} IS NULL OR ${blockSurface} = ${surface})`;
	return independentSurfaces.includes(surface)
		? sql`${blockSurface} = ${surface}`
		: sql`(${blockSurface} IS NULL OR ${blockSurface} = ${surface}
			OR (${surface} = 'all' AND ${blockSurface} NOT IN (${releaseSurfaceList})
				AND lower(${blockSurface}) NOT LIKE '% cms theme'))`;
}

/**
 * Every distinct commit named by an open deploy blocker that a deploy of
 * `surface` can end, so the event can be checked against all of them. Read in
 * pages after deduplication: a cap would leave the remaining blockers parked
 * after their commit went live.
 */
export async function listOpenWorkDeployBlockCommits(
	db: DbQueryClient,
	orgId: string,
	surface = "all",
	servingRevision = false,
	liveReviewsOnly = false,
) {
	const items = workItems;
	const block = (name: string) => jsonRead(items.metadata, ["runBlock", name]);
	const page = 200;
	const commits = new Set<string>();
	for (let after = ""; ;) {
		const rows = await db
			.select({
				commitSha: sql<string>`${block("commitSha")}`.as("commit_sha"),
				versions: sql<
					string | null
				>`string_agg(DISTINCT ${jsonRead(items.metadata, ["liveReviewVersion"])}, ', ')`.as(
					"versions",
				),
			})
			.from(items)
			.where(
				and(
					eq(items.orgId, orgId),
					eq(items.disposition, "accepted"),
					liveReviewsOnly
						? sql`${jsonRead(items.metadata, ["liveReviewVersion"])} IS NOT NULL`
						: undefined,
					sql`${block("kind")} = 'deploy' AND ${block("liveAt")} IS NULL
						AND ${deployWaitMatches(block("surface"), surface, servingRevision)}
						AND ${jsonRead(items.metadata, ["runBlock", "version"], "number")} = ${items.version}
						AND ${block("commitSha")} > ${after}`,
				),
			)
			.groupBy(block("commitSha"))
			.orderBy(sql`commit_sha`)
			.limit(page);
		for (const { commitSha, versions } of rows) {
			if (typeof commitSha === "string" && /^[a-f0-9]{40}$/.test(commitSha))
				commits.add(commitSha);
			for (const sha of versions?.match(/\b[a-f0-9]{40}\b/g) ?? [])
				commits.add(sha);
		}
		const last = rows.at(-1)?.commitSha;
		if (rows.length < page || typeof last !== "string") return [...commits];
		after = last;
	}
}

/**
 * A green Ship deploy, or a published app release, releases every deploy
 * blocker in the organization whose commit it contains and whose surface it
 * covers (see deployWaitMatches). The caller proves containment (the deployed
 * commit itself, or an ancestor of it); a deploy names the main head, rarely
 * the blocker's own commit.
 */
export async function releaseWorkDeployBlocks(
	db: DbQueryClient,
	event: {
		orgId: string;
		liveCommits: readonly string[];
		surface: string;
		/** GitHub owner/name of liveCommits; omit for other sources. */
		repository?: string;
		servingRevision?: boolean;
		servingSha?: string;
		liveReviewsOnly?: boolean;
		now: string;
	},
) {
	const commits = [...new Set(event.liveCommits)].filter((sha) =>
		/^[a-f0-9]{40}$/.test(sha),
	);
	if (!commits.length) return;
	const items = workItems;
	const metadata = items.metadata;
	const block = (name: string) => jsonRead(metadata, ["runBlock", name]);
	const liveVersion = jsonRead(metadata, ["liveReviewVersion"]);
	const servingSha = event.servingRevision && event.servingSha;
	const matches = and(
		eq(items.orgId, event.orgId),
		eq(items.disposition, "accepted"),
		event.liveReviewsOnly ? sql`${liveVersion} IS NOT NULL` : undefined,
		servingSha
			? sql`(${liveVersion} IS NULL OR string_to_array(substr(${liveVersion}, 9), ', ') <@ ${pgTextArray(commits)}::text[])`
			: sql`${liveVersion} IS NULL`,
		sql`${block("kind")} = 'deploy'
			AND ${anyIds(block("commitSha"), commits)}
			AND ${deployWaitMatches(block("surface"), event.surface, event.servingRevision)}
			AND ${block("liveAt")} IS NULL
			AND ${jsonRead(metadata, ["runBlock", "version"], "number")} = ${items.version}`,
	);
	const waiting = await db
		.select({
			id: items.id,
			reviewOf: items.reviewOfWorkItemId,
			commitSha: sql<string>`${block("commitSha")}`.as("commit_sha"),
		})
		.from(items)
		.where(matches);
	// A Check can wait for its parent delivery. Record the observed deployment before
	// releasing the blocker so a retry can finish releasing it after a partial failure.
	await recordObservedWorkDeployments(db, {
		orgId: event.orgId,
		liveAt: event.now,
		surface: event.surface,
		repository: event.repository,
		work: waiting.map((row) => ({
			workItemId: row.reviewOf ?? row.id,
			commitSha: row.commitSha,
		})),
	});
	const releasedBlock = jsonWrite(metadata, ["runBlock", "liveAt"], event.now);
	const released = await db
		.update(items)
		.set({
			metadata: servingSha
				? sql`CASE WHEN ${liveVersion} IS NULL THEN ${releasedBlock}
				ELSE ${jsonWrite(releasedBlock, ["liveReviewReceipt"], { surface: event.surface, sha: servingSha, at: event.now, repository: event.repository })} END`
				: releasedBlock,
		})
		.where(matches)
		.returning({ id: items.id });
	for (const { id } of released)
		announceCommittedWorkItemChange(event.orgId, id);
}

/** Kept per Check. One Attempt spans far fewer releases than this. */
const LIVE_REVISION_LIMIT = 50;

/** The delivered commits of each open live Check, by the surface it reads. */
export async function listOpenLiveReviewCommits(
	db: DbQueryClient,
	orgId: string,
) {
	const items = workItems;
	const surface = jsonRead(items.metadata, ["liveReviewReceipt", "surface"]);
	const rows = await db
		.select({
			surface: sql<string>`${surface}`.as("surface"),
			version:
				sql<string>`${jsonRead(items.metadata, ["liveReviewVersion"])}`.as(
					"version",
				),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(items.metadata, ["liveReviewVersion"])} IS NOT NULL`,
				sql`${surface} IS NOT NULL`,
			),
		);
	const commits = new Map<string, Set<string>>();
	for (const row of rows) {
		const known = commits.get(row.surface) ?? new Set<string>();
		for (const sha of row.version.match(/\b[a-f0-9]{40}\b/g) ?? [])
			known.add(sha);
		commits.set(row.surface, known);
	}
	return commits;
}

/**
 * Main moves faster than a Check. Add the revision a surface was just read to
 * serve to the history of its open live Checks. The caller reads the surface's
 * own version endpoint and proves which delivered commits the revision
 * contains; a revision missing any of them is kept too, because it ends the
 * time the one before it was served.
 */
export async function recordLiveReviewRevision(
	db: DbQueryClient,
	params: {
		orgId: string;
		surface: string;
		repository: string;
		sha: string;
		/** When the surface answered. */
		at: string;
		liveCommits: readonly string[];
		workItemId?: string;
	},
) {
	const items = workItems;
	const { surface, repository, sha, at } = params;
	const version = jsonRead(items.metadata, ["liveReviewVersion"]);
	const last = (name: string) =>
		jsonRead(items.metadata, ["liveReviewRevisions", "-1", name]);
	const contains = sql`(string_to_array(substr(${version}, 9), ', ') <@ ${pgTextArray(params.liveCommits)}::text[])`;
	const entry = sql`${JSON.stringify({ surface, sha, at, repository })}::text::jsonb || jsonb_build_object('contains', ${contains})`;
	const revisions = sql`coalesce(${jsonRead(items.metadata, ["liveReviewRevisions"], "json")}, '[]'::jsonb) || jsonb_build_array(${entry})`;
	await db
		.update(items)
		.set({
			metadata: sql`jsonb_set(${items.metadata}, '{liveReviewRevisions}', jsonb_path_query_array(${revisions}, ${sql.raw(`'$[last - ${LIVE_REVISION_LIMIT - 1} to last]'`)}))`,
		})
		.where(
			and(
				eq(items.orgId, params.orgId),
				eq(items.disposition, "accepted"),
				params.workItemId ? eq(items.id, params.workItemId) : undefined,
				sql`${version} IS NOT NULL`,
				sql`${jsonRead(items.metadata, ["liveReviewReceipt", "surface"])} = ${surface}`,
				sql`(${last("sha")} IS DISTINCT FROM ${sha} OR ${last("contains")} IS DISTINCT FROM ${contains}::text)`,
			),
		);
}

type LiveReviewReceipt = {
	surface: string;
	sha: string;
	at: string;
	repository?: string;
	contains?: boolean;
};

function isReceipt(
	value: unknown,
	surface: string,
): value is LiveReviewReceipt {
	return (
		isRecord(value) &&
		value.surface === surface &&
		typeof value.sha === "string" &&
		typeof value.at === "string"
	);
}

function recordedRevisions(metadata: WorkItem["metadata"], surface: string) {
	const recorded: unknown = metadata?.liveReviewRevisions;
	return (Array.isArray(recorded) ? recorded : []).filter((row) =>
		isReceipt(row, surface),
	);
}

/** The repository the release reports of a live Check name. */
export function liveReviewRepository(
	metadata: WorkItem["metadata"],
	surface: string,
) {
	const opening = metadata?.liveReviewReceipt;
	return [
		...(isReceipt(opening, surface) ? [opening] : []),
		...recordedRevisions(metadata, surface),
	].find((row) => row.repository)?.repository;
}

/** The receipt that let a live Check start; the Attempt must begin after it. */
export function liveReviewOpening(
	metadata: WorkItem["metadata"],
	surface: string,
	startedAt: string,
): LiveReviewReceipt | undefined {
	const receipt = metadata?.liveReviewReceipt;
	return isReceipt(receipt, surface) &&
		Date.parse(receipt.at) <= Date.parse(startedAt)
		? receipt
		: undefined;
}

/**
 * The recorded receipt for the revision a Check says it observed. It must
 * contain every delivered commit and have been served during the Attempt: one
 * already replaced when the Attempt started cannot be what the Check saw.
 */
export function liveReviewReceiptOf(
	metadata: WorkItem["metadata"],
	observed: { surface: string; sha: string; startedAt: string },
): LiveReviewReceipt | undefined {
	const { surface, sha, startedAt } = observed;
	const opening = liveReviewOpening(metadata, surface, startedAt);
	if (!opening) return;
	const served = [
		{ ...opening, contains: true },
		...recordedRevisions(metadata, surface),
	].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return served.find((row, index) => {
		const next = served[index + 1];
		return (
			row.sha === sha &&
			row.contains === true &&
			(!next || Date.parse(next.at) > Date.parse(startedAt))
		);
	});
}
