import { describe, expect, test } from "bun:test";
import { findUnboundedInArrays } from "./lint-d1-bound-params.ts";
import { findDuplicateOutputColumns } from "./lint-d1-columns.ts";

describe("findDuplicateOutputColumns", () => {
	test("flags two entries reaching for the same column across a join", () => {
		const findings = findDuplicateOutputColumns(
			"q.ts",
			`const rows = await db
				.select({
					grantId: tediEntrustmentGrants.id,
					activityId: entrustableActivities.id,
					taskFamily: entrustableActivities.taskFamily,
				})
				.from(tediEntrustmentGrants)
				.innerJoin(entrustableActivities, eq(a, b));`,
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.column).toBe("id");
		expect(findings[0]?.receivers).toEqual([
			"entrustableActivities",
			"tediEntrustmentGrants",
		]);
	});
});

describe("findUnboundedInArrays", () => {
	test("flags an inArray over a bare caller-supplied list", () => {
		const findings = findUnboundedInArrays(
			"q.ts",
			`export async function listByIds(db: DbClient, ids: string[]) {
				return db.select().from(items).where(inArray(items.id, ids));
			}`,
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.argument).toBe("ids");
	});
});
