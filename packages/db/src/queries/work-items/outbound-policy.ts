import {
	OutboundPolicySchema,
	type OutboundPolicy,
} from "@tedix/api-contract/schemas/outbound";
import { eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonWrite } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { organizations as organizationsTable } from "../../schema/organizations";

export async function getOutboundPolicy(
	db: DbQueryClient,
	orgId: string,
): Promise<OutboundPolicy> {
	const organizations = coreTable(db, organizationsTable);
	const [row] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1);
	return OutboundPolicySchema.parse(
		row?.metadata?.outboundReview ?? { routes: [] },
	);
}

export async function putOutboundPolicy(
	db: DbQueryClient,
	orgId: string,
	policy: OutboundPolicy,
) {
	const organizations = coreTable(db, organizationsTable);
	await db
		.update(organizations)
		.set({
			metadata: jsonWrite(
				db,
				organizations.metadata,
				["outboundReview"],
				policy,
			),
		})
		.where(eq(organizations.id, orgId));
}
