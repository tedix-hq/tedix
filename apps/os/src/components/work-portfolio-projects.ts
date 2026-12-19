import type { PortfolioBucket } from "@tedix/api-contract/schemas/organization-portfolio";
import type {
	Project,
	ProjectPortfolioEntry,
} from "@tedix/api-contract/contracts/projects";
import { normalizeD1Timestamp } from "@/lib/time";

function metadataString(project: Project, key: string): string | null {
	const value = project.metadata?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function portfolioBucketOf(
	project: Project,
	buckets: readonly PortfolioBucket[],
): string | null {
	const raw = metadataString(project, "portfolioBucket")?.toLowerCase();
	return buckets.find((bucket) => bucket.key === raw)?.key ?? null;
}

/** One project as the Projects list shows it. */
export type ProjectListEntry = {
	row: ProjectPortfolioEntry;
	project: Project;
	title: string;
	org: string | null;
	section: PortfolioBucket | null;
	brief: string | null;
	/** Work Items still to do: proposed plus accepted. */
	open: number;
	done: number;
	needsYou: number;
	lastActivity: string | null;
};

export const PROJECT_STATUS_GROUPS = [
	{ status: "active", label: "Active", collapsed: false },
	{ status: "paused", label: "Paused", collapsed: false },
	{ status: "done", label: "Done", collapsed: true },
	{ status: "archived", label: "Archived", collapsed: true },
] as const satisfies readonly {
	status: Project["status"];
	label: string;
	collapsed: boolean;
}[];

export type ProjectWhoFilter = "all" | "needs_you" | "mine";

export type ProjectListFilter = {
	query: string;
	who: ProjectWhoFilter;
	/** A section key, or null for every section. */
	section: string | null;
};

/** Every portfolio row as a list entry; nothing is dropped or folded away. */
export function projectListEntries(
	rows: readonly ProjectPortfolioEntry[],
	buckets: readonly PortfolioBucket[],
	openInteractions: readonly InboxRow[] = [],
): ProjectListEntry[] {
	return rows.map((row) => {
		const { project } = row;
		const sectionKey = portfolioBucketOf(project, buckets);
		const brief = projectBriefLine(project.description);
		return {
			row,
			project,
			title: metadataString(project, "portfolioTitle") ?? project.name,
			org: metadataString(project, "portfolioOrg"),
			section: buckets.find((bucket) => bucket.key === sectionKey) ?? null,
			brief: brief && !isPlaceholderBrief(brief) ? brief : null,
			open:
				(row.byDisposition.proposed ?? 0) + (row.byDisposition.accepted ?? 0),
			done: row.byDisposition.completed ?? 0,
			needsYou: openInteractions.filter(
				(interaction) =>
					interaction.request.projectId === project.id ||
					interaction.workItem?.projectId === project.id,
			).length,
			lastActivity: latestActivity([
				project.updatedAt,
				project.createdAt,
				row.lastActivityAt,
			]),
		};
	});
}

export function filterProjects(
	entries: readonly ProjectListEntry[],
	filter: ProjectListFilter,
	currentUserId?: string,
): ProjectListEntry[] {
	const words = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	return entries.filter((entry) => {
		if (filter.section && entry.section?.key !== filter.section) return false;
		if (filter.who === "needs_you" && entry.needsYou === 0) return false;
		if (
			filter.who === "mine" &&
			(!currentUserId || entry.project.ownerUserId !== currentUserId)
		)
			return false;
		if (!words.length) return true;
		const haystack = [
			entry.title,
			entry.project.name,
			entry.project.key,
			entry.brief,
			entry.section?.label,
		]
			.filter(Boolean)
			.join(" ")
			.toLowerCase();
		return words.every((word) => haystack.includes(word));
	});
}

const byRecentActivity = (a: ProjectListEntry, b: ProjectListEntry) =>
	(b.lastActivity ?? "").localeCompare(a.lastActivity ?? "") ||
	a.title.localeCompare(b.title);

/** Status groups in a fixed order, newest activity first; empty groups are left out. */
export function groupProjectsByStatus(entries: readonly ProjectListEntry[]) {
	return PROJECT_STATUS_GROUPS.map((group) => ({
		...group,
		entries: entries
			.filter((entry) => entry.project.status === group.status)
			.sort(byRecentActivity),
	})).filter((group) => group.entries.length > 0);
}

/** Sections that hold at least one project, in the owner's configured order. */
export function usedSections(
	entries: readonly ProjectListEntry[],
	buckets: readonly PortfolioBucket[],
) {
	return buckets
		.map((bucket) => ({
			...bucket,
			count: entries.filter((entry) => entry.section?.key === bucket.key)
				.length,
		}))
		.filter((bucket) => bucket.count > 0);
}

/** The first line of a description that carries words, without list/heading marks. */
function projectBriefLine(description: string | null): string | null {
	for (const line of description?.split(/\r?\n/) ?? []) {
		const text = line.replace(/^\s*(?:#+|[-*>]|\d+[.)])\s*/, "").trim();
		if (text) return text;
	}
	return null;
}

/** Placeholder briefs (containing "No records yet; owner to define") read as empty. */
function isPlaceholderBrief(brief: string): boolean {
	return /\bno records yet\b/i.test(brief);
}

/** Newest of the given timestamps (D1 or ISO), or null. */
export function latestActivity(
	timestamps: ReadonlyArray<string | null | undefined>,
): string | null {
	let latest: { at: string; ms: number } | null = null;
	for (const at of timestamps) {
		if (!at) continue;
		const iso = normalizeD1Timestamp(at);
		const ms = Date.parse(iso);
		if (!Number.isNaN(ms) && (!latest || ms > latest.ms))
			latest = { at: iso, ms };
	}
	return latest?.at ?? null;
}

type InboxRow = {
	request: {
		id: string;
		subject: string;
		metadata?: unknown;
		workItemId?: string | null;
		projectId?: string | null;
		requestedAt: string;
	};
	effectiveState: string;
	workItem: { id: string; title: string; projectId: string | null } | null;
};
