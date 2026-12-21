import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { insertAuditEvent } from "./audit/write";
import { getPersonalRequestConsent } from "./personal-request-consent";

describe("personal request consent admission evidence", () => {
	it("pins a request to its first human and refuses cross-org and machine audit rows", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		const row = {
			id: "personal-request:org-1:root",
			organizationId: "org-1",
			actorId: "first-human",
			actorType: "user" as const,
			action: "personal.request.admitted",
			resourceType: "run",
			resourceId: "root",
			ignoreDuplicates: true,
		};
		await insertAuditEvent(db, row);
		await insertAuditEvent(db, { ...row, actorId: "second-human" });
		expect(
			(await getPersonalRequestConsent(db, "org-1", "root"))?.actorId,
		).toBe("first-human");
		expect(
			await getPersonalRequestConsent(db, "org-2", "root"),
		).toBeUndefined();
		await insertAuditEvent(db, {
			...row,
			id: "personal-request:org-1:machine",
			actorType: "tedi",
		});
		expect(
			await getPersonalRequestConsent(db, "org-1", "machine"),
		).toBeUndefined();
	});
});
