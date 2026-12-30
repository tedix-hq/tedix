import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import type { RouterContractClient } from "@tedix/api-contract/types";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { runLocalPostgresSql } from "@tedix/db/test/local-postgres";
import { uid } from "../apps/os/dev/demo-pack";
import { ORG, WORKSPACE } from "./local-demo-pack-ids";
import { localWorkspaceFiles } from "./local-workspace-seed";

/** Older Mac apps seeded the demo into the same database as people's folders. */
export async function removeDesktopExamples(
	url: string,
	statePath: string,
	client: RouterContractClient<ApiContract>,
): Promise<void> {
	const receipt = join(statePath, "sample-company-removed");
	if (existsSync(receipt)) return;

	// Retire the sample Work apps by their original revisions. A person may
	// have built other apps or created files in those workspaces.
	await runLocalPostgresSql(
		url,
		`UPDATE os_gadgets SET status = 'archived'
		 WHERE organization_id = $1 AND workspace_id = $2
		 AND current_revision_id IN ($3, $4)`,
		[ORG, WORKSPACE, uid(50, 10), uid(50, 11)],
	);

	// Archive untouched sample files through the workspace storage owner. A
	// renamed, moved or edited sample has become part of the person's work.
	for (const { workspaceId, tables } of localWorkspaceFiles()) {
		for (const { id, current_revision_id, title } of tables.os_outputs ?? []) {
			if (typeof id !== "string") continue;
			const [active] = await runLocalPostgresSql(
				url,
				`SELECT output_id FROM workspace_output_index
				 WHERE organization_id = $1 AND workspace_id = $2 AND output_id = $3
				 AND revision_id = $4 AND title = $5 AND is_current = 1 AND status = 'active'`,
				[ORG, workspaceId, id, current_revision_id ?? null, title ?? null],
			);
			if (!active) continue;
			try {
				await client.osWorkspaces.outputs.archive({ outputId: id });
			} catch (error) {
				// Sharing or using an example from other work also makes it theirs.
				if (
					!isRecord(error) ||
					error.code !== "CONFLICT" ||
					!isRecord(error.data) ||
					error.data.code !== "ROW_IN_USE"
				)
					throw error;
			}
		}
	}

	// Close only the sample requests. Keep their history, including any
	// replies a person submitted before upgrading.
	await runLocalPostgresSql(
		url,
		`UPDATE work_interactions SET status = 'cancelled',
		 cancelled_at = '${new Date().toISOString()}', resolution_fence = gen_random_uuid()::text,
		 version = version + 1
		 WHERE org_id = '${ORG}' AND status = 'open' AND metadata @> '{"sampleData":true}';
		 DELETE FROM work_items AS item
		 WHERE org_id = '${ORG}' AND admission_spec_revision = 'sample-pack-v1'
		 AND version = 1 AND metadata @> '{"sampleData":true}'
		 AND NOT EXISTS (SELECT 1 FROM work_item_comments WHERE work_item_id = item.id)
		 AND NOT EXISTS (SELECT 1 FROM work_item_relations
		   WHERE from_work_item_id = item.id OR to_work_item_id = item.id)
		 AND NOT EXISTS (SELECT 1 FROM work_items WHERE parent_work_item_id = item.id)
		 AND NOT EXISTS (SELECT 1 FROM work_item_sources WHERE work_item_id = item.id)
		 AND NOT EXISTS (SELECT 1 FROM work_interactions WHERE work_item_id = item.id)
		 AND NOT EXISTS (SELECT 1 FROM work_events WHERE work_item_id = item.id
		   AND NOT (payload @> '{"sampleData":true}'));
		 DELETE FROM work_events
		 WHERE org_id = '${ORG}' AND payload @> '{"sampleData":true}';`,
	);
	writeFileSync(receipt, "", { mode: 0o600 });
}
