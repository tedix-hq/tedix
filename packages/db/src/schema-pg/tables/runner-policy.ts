import { integer, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { organizations } from "./access";

export const runnerPolicyRevisions = pgTable(
	"runner_policy_revisions",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		revision: integer("revision").notNull(),
		policy: jsonb("policy").$type<OrganizationRunnerPolicy>().notNull(),
		updatedAt: text("updated_at").notNull(),
		updatedBy: text("updated_by").notNull(),
		reason: text("reason"),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.revision] })],
);
