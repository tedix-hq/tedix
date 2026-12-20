import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getTediLearnedCapabilities,
	invalidateTediLearnedCapabilityBefore,
	upsertTediLearnedCapability,
} from "./cognitive/learned-capabilities";

/**
 * Verify deterministic upserts, tenant-filtered reads, and chunking on the
 * migrated knowledge store.
 */
async function realDb() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'Example', 'example'), ('org-other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi-1', 'org-1', 'First', 'first'),
		       ('tedi-0', 'org-1', 'Start', 'start'),
		       ('tedi-84', 'org-1', 'End', 'end');
	`);
	return db;
}

const ORG = "org-1";

describe("upsertTediLearnedCapability + getTediLearnedCapabilities", () => {
	it("invalidates only a profile older than the correction revision", async () => {
		const db = await realDb();
		await upsertTediLearnedCapability(db, {
			organizationId: ORG,
			tediId: "tedi-1",
			learnedDescription: "stale",
			evidenceCount: 4,
			successRate: 1,
			updatedAt: "2026-09-23T00:00:00.000Z",
		});
		await invalidateTediLearnedCapabilityBefore(db, {
			organizationId: ORG,
			tediId: "tedi-1",
			correctionAt: "2026-09-24T00:00:00.000Z",
		});
		expect((await getTediLearnedCapabilities(db, ORG, ["tedi-1"])).size).toBe(
			0,
		);
		await upsertTediLearnedCapability(db, {
			organizationId: ORG,
			tediId: "tedi-1",
			learnedDescription: "revised",
			evidenceCount: 4,
			successRate: 0.75,
			updatedAt: "2026-09-25T00:00:00.000Z",
		});
		await invalidateTediLearnedCapabilityBefore(db, {
			organizationId: ORG,
			tediId: "tedi-1",
			correctionAt: "2026-09-24T00:00:00.000Z",
		});
		expect(
			(await getTediLearnedCapabilities(db, ORG, ["tedi-1"])).get("tedi-1")
				?.learnedDescription,
		).toBe("revised");
	});

	it("scopes reads by org", async () => {
		const db = await realDb();
		await upsertTediLearnedCapability(db, {
			organizationId: "org-other",
			tediId: "tedi-1",
			learnedDescription: "other org's evidence",
			evidenceCount: 4,
			successRate: 0.75,
		});
		expect((await getTediLearnedCapabilities(db, ORG, ["tedi-1"])).size).toBe(
			0,
		);
	});

	it("chunks reads across > 80 tedi ids", async () => {
		const db = await realDb();
		const ids = Array.from({ length: 85 }, (_, i) => `tedi-${i}`);
		// Seed the first and last so both chunks must be read to find them.
		for (const tediId of [ids[0]!, ids[84]!]) {
			await upsertTediLearnedCapability(db, {
				organizationId: ORG,
				tediId,
				learnedDescription: `learned for ${tediId}`,
				evidenceCount: 3,
				successRate: 1,
			});
		}
		const learned = await getTediLearnedCapabilities(db, ORG, ids);
		expect(learned.size).toBe(2);
		expect(learned.get("tedi-0")?.learnedDescription).toBe(
			"learned for tedi-0",
		);
		expect(learned.get("tedi-84")?.learnedDescription).toBe(
			"learned for tedi-84",
		);
	});
});
