import { expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { tediRationaleRecords } from "../../schema/rationale-records";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getDecisionEpisodeProjections } from "./decision-episodes";

it("caps oversized episode requests before building D1 lookups", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		const db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
		const access = { orgId: "example-org", tediId: "example-tedi" };
		for (let index = 0; index < 50; index++) {
			await db.insert(tediRationaleRecords).values({
				...access,
				id: `decision-${index}`,
				action: "Review plan",
				rationale: "Checked the proposal",
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
				objectiveId: `objective-${index}`,
				workItemId: `work-${index}`,
				runId: `run-${index}`,
			});
		}

		const episodes = await getDecisionEpisodeProjections(db, access, 500);

		expect(episodes).toHaveLength(25);
	} finally {
		sqlite.close();
	}
});
