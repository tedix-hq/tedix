import { and, eq, inArray, ne } from "drizzle-orm";
import type { DbClient } from "../client";
import { projects } from "../schema/projects";
import type { WorkItemKind } from "../schema/work-item-enums";
import { workItems } from "../schema/work-items";
import { chunkForBoundParams } from "../utils/batch";
import type { ScannedItem } from "./work-title-similarity";

/** IN() chunk size for id batch fetches (D1 100-bound-param cap). */
const IN_LIST_CHUNK = 80;

const MAX_TITLE_LENGTH = 200;

export type WorkGraphNamingIssue =
	| "empty_title"
	| "overlong_title"
	| "tier_violation"
	| "orphan_project"
	| "unfiled_project_match"
	| "orphan_parent";

export interface WorkGraphNamingFinding {
	workItemId: string;
	issue: WorkGraphNamingIssue;
	detail: string;
	suggestedAction: "flag";
}

/**
 * Naming / structural-consistency defects over the scanned set: empty or
 * overlong titles, an orphan project ref (missing / cross-org / archived), and
 * an orphan parent ref (missing / cross-org). Parent and project rows are
 * batch-fetched by id (chunked) so this stays inside the gateway budget; the
 * org's project keys are fetched once, and only when an unlinked row is present.
 */
/** Project identity usable for title matching: its key and its name. */
interface ProjectTitleEntry {
	id: string;
	key: string;
	needles: string[];
}

/** Words too generic to identify a project from a title mention. */
const TITLE_MATCH_MIN_LENGTH = 4;

/**
 * Does this title name a project?
 *
 * Deliberately conservative and REPORT-ONLY. A title mention is evidence that a
 * human should look, never grounds to move work: "Compare Acme visibility
 * with direct competitors" mentions a client but legitimately belongs to a
 * marketing project, and auto-filing it would be wrong. The steward's job here
 * is to end the silence, not to decide ownership.
 *
 * Matches on word boundaries against the project key and name so `ACME` does
 * not match `acmesearch`, and skips needles under
 * {@link TITLE_MATCH_MIN_LENGTH} because two- and three-letter keys produce
 * noise rather than signal.
 */
function projectNamedInTitle(
	title: string,
	index: ProjectTitleEntry[],
): ProjectTitleEntry | null {
	const haystack = ` ${title.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
	for (const entry of index) {
		for (const needle of entry.needles) {
			if (haystack.includes(` ${needle} `)) return entry;
		}
	}
	return null;
}

export async function detectNamingIssues(
	db: DbClient,
	orgId: string,
	scanned: ScannedItem[],
): Promise<WorkGraphNamingFinding[]> {
	const findings: WorkGraphNamingFinding[] = [];

	const parentIds = [
		...new Set(
			scanned
				.map((item) => item.parentWorkItemId)
				.filter((id): id is string => Boolean(id)),
		),
	];
	const projectIds = [
		...new Set(
			scanned
				.map((item) => item.projectId)
				.filter((id): id is string => Boolean(id)),
		),
	];

	const parentMap = new Map<
		string,
		{ orgId: string; workKind: WorkItemKind }
	>();
	for (const ids of chunkForBoundParams(parentIds, IN_LIST_CHUNK)) {
		const rows = await db
			.select({
				id: workItems.id,
				orgId: workItems.orgId,
				workKind: workItems.workKind,
			})
			.from(workItems)
			.where(inArray(workItems.id, ids));
		for (const row of rows) {
			parentMap.set(row.id, { orgId: row.orgId, workKind: row.workKind });
		}
	}

	const projectMap = new Map<string, { orgId: string; status: string }>();
	for (const ids of chunkForBoundParams(projectIds, IN_LIST_CHUNK)) {
		const rows = await db
			.select({
				id: projects.id,
				orgId: projects.orgId,
				status: projects.status,
			})
			.from(projects)
			.where(inArray(projects.id, ids));
		for (const row of rows) {
			projectMap.set(row.id, { orgId: row.orgId, status: row.status });
		}
	}

	const projectTitleIndex: ProjectTitleEntry[] = [];
	// One read serves both the label resolver and the title matcher.
	if (scanned.some((item) => !item.projectId)) {
		const rows = await db
			.select({ id: projects.id, key: projects.key, name: projects.name })
			.from(projects)
			.where(and(eq(projects.orgId, orgId), ne(projects.status, "archived")));
		for (const row of rows) {
			const needles = [row.key, row.name]
				.flatMap((value) =>
					String(value ?? "")
						.toLowerCase()
						.split(/[^a-z0-9]+/),
				)
				.filter((word) => word.length >= TITLE_MATCH_MIN_LENGTH);
			if (needles.length > 0) {
				projectTitleIndex.push({
					id: row.id,
					key: row.key,
					needles: [...new Set(needles)],
				});
			}
		}
	}

	for (const item of scanned) {
		if (item.title.trim().length === 0) {
			findings.push({
				workItemId: item.id,
				issue: "empty_title",
				detail: "Work item has an empty or whitespace-only title.",
				suggestedAction: "flag",
			});
		} else if (item.title.length > MAX_TITLE_LENGTH) {
			findings.push({
				workItemId: item.id,
				issue: "overlong_title",
				detail: `Title is ${item.title.length} chars (> ${MAX_TITLE_LENGTH}).`,
				suggestedAction: "flag",
			});
		}

		if (item.parentWorkItemId) {
			const parent = parentMap.get(item.parentWorkItemId);
			if (!parent) {
				findings.push({
					workItemId: item.id,
					issue: "orphan_parent",
					detail: `parentWorkItemId ${item.parentWorkItemId} does not exist.`,
					suggestedAction: "flag",
				});
			} else if (parent.orgId !== orgId) {
				findings.push({
					workItemId: item.id,
					issue: "orphan_parent",
					detail: `parentWorkItemId ${item.parentWorkItemId} belongs to another org.`,
					suggestedAction: "flag",
				});
			}
		}

		if (item.projectId) {
			const project = projectMap.get(item.projectId);
			if (!project) {
				findings.push({
					workItemId: item.id,
					issue: "orphan_project",
					detail: `projectId ${item.projectId} does not exist.`,
					suggestedAction: "flag",
				});
			} else if (project.orgId !== orgId) {
				findings.push({
					workItemId: item.id,
					issue: "orphan_project",
					detail: `projectId ${item.projectId} belongs to another org.`,
					suggestedAction: "flag",
				});
			} else if (project.status === "archived") {
				findings.push({
					workItemId: item.id,
					issue: "orphan_project",
					detail: `projectId ${item.projectId} is archived.`,
					suggestedAction: "flag",
				});
			}
		} else {
			// Neither FK nor label, but the TITLE names a project. This is the gap
			// `unlinked_project` cannot see: a batch of items carried no project
			// reference at all and simply drifted, so a whole client engagement
			// rolled up as two items until someone went looking.
			const named = projectNamedInTitle(item.title, projectTitleIndex);
			if (named) {
				findings.push({
					workItemId: item.id,
					issue: "unfiled_project_match",
					detail: `Title names project "${named.key}" (${named.id}) but the item is filed under no project. Confirm before linking — a title mention is a hint, not ownership.`,
					suggestedAction: "flag",
				});
			}
		}
	}

	return findings;
}
