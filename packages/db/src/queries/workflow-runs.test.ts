import { expect, it } from "vite-plus/test";
import { createMigratedStore } from "../test/migrated-stores";
import {
	completeWorkflowRunRecord,
	createWorkflowRunRecord,
	getLatestWorkflowRunRecordsByTypes,
} from "./workflow-runs";

it.each(["d1", "postgres"] as const)(
	"persists workflow completion and JSON output on %s",
	async (store) => {
		const { db, close } = await createMigratedStore(store);
		try {
			const created = await createWorkflowRunRecord(db, {
				workflowType: "receipt",
				workflowId: "receipt",
				trigger: "test",
				output: { nested: [true, null] },
			});
			expect(created.output).toEqual({ nested: [true, null] });
			const completed = await completeWorkflowRunRecord(db, created.id, {
				status: "completed",
				output: { result: [1, 2] },
			});
			expect(completed).toMatchObject({
				id: created.id,
				status: "completed",
				output: { result: [1, 2] },
			});
			expect(
				await getLatestWorkflowRunRecordsByTypes(db, [
					"receipt",
					...Array.from({ length: 150 }, (_, i) => `missing-${i}`),
				]),
			).toEqual([completed]);
		} finally {
			await close();
		}
	},
	30_000,
);
