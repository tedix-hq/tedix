import { and, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { readIdentityRoutingValue } from "../../identity-routing-cache";
import type { DbQueryClient } from "../../query-client";
import {
	type Organization,
	organizations as d1Organizations,
} from "../../schema/organizations";
import { projects as d1Projects } from "../../schema/projects";

/**
 * True once offboarding has started: phase-one cancellation stamps
 * `metadata.cancelledAt`, retirement stamps `metadata.retiredAt`. Such an
 * organization keeps its rows and existing grants during the grace period, but
 * is no longer offered as a workspace or a new consent selection.
 */
export function isOrganizationOffboarding(
	metadata: Organization["metadata"] | Record<string, unknown> | null,
): boolean {
	const lifecycle = metadata as {
		cancelledAt?: unknown;
		retiredAt?: unknown;
	} | null;
	return Boolean(lifecycle?.cancelledAt || lifecycle?.retiredAt);
}

async function getOrganizationRoutingMetadata(db: DbQueryClient, id: string) {
	return readIdentityRoutingValue(
		db,
		["organization-metadata", id],
		async () => {
			const organizations = coreTable(db, d1Organizations);
			const [row] = await db
				.select({ metadata: organizations.metadata })
				.from(organizations)
				.where(eq(organizations.id, id))
				.limit(1);
			return row?.metadata;
		},
	);
}

export async function getOrganizationSecretEgressMode(
	db: DbQueryClient,
	id: string,
): Promise<"block" | "warn"> {
	const metadata = await getOrganizationRoutingMetadata(db, id);
	return metadata?.secretEgressMode === "warn" ? "warn" : "block";
}

/**
 * Whether the organization turned personal-data redaction on for tool results.
 * Absent or malformed metadata resolves to off.
 */
export async function getOrganizationPersonalDataRedaction(
	db: DbQueryClient,
	id: string,
): Promise<boolean> {
	const metadata = await getOrganizationRoutingMetadata(db, id);
	return metadata?.personalDataRedaction?.enabled === true;
}

/**
 * The organization's workspace chat settings, unchecked: its own list of
 * read-only command shapes and its default approval mode; each undefined
 * when it keeps none.
 */
export async function getOrganizationAgentDefaults(
	db: DbQueryClient,
	id: string,
): Promise<{ readOnlyCommands: unknown; defaultApprovalMode: unknown }> {
	const metadata = await getOrganizationRoutingMetadata(db, id);
	return {
		readOnlyCommands: metadata?.readOnlyCommands,
		defaultApprovalMode: metadata?.defaultApprovalMode,
	};
}

export async function getOrganizationSessionProjectBindings(
	db: DbQueryClient,
	id: string,
) {
	const projects = coreTable(db, d1Projects);
	const metadata = await getOrganizationRoutingMetadata(db, id);
	const bindings = metadata?.sessionProjectBindings ?? [];
	const ids = [...new Set(bindings.map((binding) => binding.projectId))];
	const targets = await db
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.orgId, id), anyIds(db, projects.id, ids)));
	const valid = new Set(targets.map((target) => target.id));
	return bindings.filter((binding) => valid.has(binding.projectId));
}
