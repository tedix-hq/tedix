import { jsonWrite } from "../../core-store/pg-sql";
import { organizations } from "../../schema-pg/tables/access";
import {
	OutboundPolicySchema,
	type OutboundPolicy,
} from "@tedix/api-contract/schemas/outbound";
import { eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

export async function getOutboundPolicy(
	db: DbQueryClient,
	orgId: string,
): Promise<OutboundPolicy> {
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
	await db
		.update(organizations)
		.set({
			metadata: jsonWrite(organizations.metadata, ["outboundReview"], policy),
		})
		.where(eq(organizations.id, orgId));
}
