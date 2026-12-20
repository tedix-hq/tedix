import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { describe, expect, it } from "vite-plus/test";
import { kernelRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { steeringWithdrawalEventId } from "@tedix/db/queries/kernel-runtime-steering";
import { fetchConversationHistory } from "./context-history";
import { excludeWithdrawnSteering } from "./steering-history";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";

describe("withdrawn steering history", () => {
	it("retains audit rows while excluding withdrawn text from transcript and future Home model context", async () => {
		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, "org-1");
		const db = core.db;
		for (const [id, content] of [
			["keep", "Keep this direction"],
			["withdraw", "Do not replay this draft"],
		] as const)
			await db.insert(kernelRuntimeEvents).values({
				id,
				messageId: id,
				organizationId: "org-1",
				conversationId: "home:one",
				kind: "message.received",
				payload: { role: "user", content, metadata: { steeringId: id } },
				createdAt: "2026-10-26T00:00:00Z",
			});
		await db.insert(kernelRuntimeEvents).values({
			id: steeringWithdrawalEventId("org-1", "withdraw"),
			messageId: "withdraw",
			organizationId: "org-1",
			conversationId: "home:one",
			kind: "message.progress",
			payload: { action: "home.steering.withdrawn" },
			createdAt: "2026-10-26T00:00:01Z",
		});
		const audit = await listKernelRuntimeEvents(db, {
			organizationId: "org-1",
			conversationId: "home:one",
		});
		expect(audit).toHaveLength(3);
		expect(
			(await excludeWithdrawnSteering(db, "org-1", "home:one", audit)).map(
				(row) => row.messageId,
			),
		).not.toContain("withdraw");
		const history = await fetchConversationHistory(db, "org-1", "home:one");
		expect(JSON.stringify(history.messages)).toContain("Keep this direction");
		expect(JSON.stringify(history.messages)).not.toContain(
			"Do not replay this draft",
		);
	});
});
