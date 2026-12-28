import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { withD1Ledger } from "../../d1-ledger";
import { createPolicyPack, getRuntimeProfileById } from "./definitions";
import {
	publishPolicyPackRevision,
	publishRuntimeProfileRevision,
	rollbackRuntimeProfileRevision,
	rollbackPolicyPackRevision,
} from "./revisions";
import { getActiveSystemPolicy } from "./system-policy";
import { tedis } from "../../schema-pg/tables/tedis";

const trustPolicy = {
	name: "Trust",
	slug: "installation-trust",
	scope: "system",
	target: "shared",
	status: "active",
	version: 1,
	publishedBy: "operator",
	definition: { marker: "first" },
} as const;

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Org', 'org');
		INSERT INTO runtime_profiles
			(id, organization_id, name, slug, scope, status, version, config, published_at)
		VALUES ('rp-1', 'org-1', 'Default', 'default', 'organization', 'active', 1, '{"model":"a"}', '2026-01-01T00:00:00.000Z');
		INSERT INTO tedis
			(id, organization_id, name, slug, runtime_profile_id)
		VALUES ('tedi-1', 'org-1', 'Tedi', 'tedi', 'rp-1');
	`);
	const setPolicyStatus = (id: string, status: string) =>
		engine.query("UPDATE policy_packs SET status = $1 WHERE id = $2", [
			status,
			id,
		]);
	return { db, engine, tedis, setPolicyStatus };
}

describe("immutable control-plane revisions", () => {
	it("refreshes ownerless policy authority after creation, publication and revocation in one invocation", async () => {
		const { db } = await setup();
		await withD1Ledger("request", async () => {
			const read = () => getActiveSystemPolicy(db, trustPolicy.slug);
			await createPolicyPack(db, { ...trustPolicy, organizationId: "org-1" });
			expect(await read()).toBeNull();
			const policy = await createPolicyPack(db, { ...trustPolicy, version: 2 });
			expect(await read()).toEqual({
				version: 2,
				definition: trustPolicy.definition,
			});
			const published = await publishPolicyPackRevision(db, {
				revisionId: policy.id,
				publishedBy: "operator",
				definition: { marker: "second" },
			});
			if (!published.ok) throw new Error("expected policy publication");
			expect(await read()).toEqual({
				version: 3,
				definition: { marker: "second" },
			});
			const archived = await publishPolicyPackRevision(db, {
				revisionId: published.revision.id,
				status: "archived",
				changeSummary: "Archived definition",
			});
			expect(archived.ok).toBe(true);
			expect(await read()).toBeNull();
		});
	});

	it("reads rolled-back authority and sees direct status changes in the next invocation", async () => {
		const { db, tedis, setPolicyStatus } = await setup();
		const read = () =>
			withD1Ledger("request", () =>
				getActiveSystemPolicy(db, trustPolicy.slug),
			);
		const policy = await createPolicyPack(db, trustPolicy);
		const published = await publishPolicyPackRevision(db, {
			revisionId: policy.id,
			publishedBy: "operator",
			definition: { marker: "second" },
		});
		if (!published.ok) throw new Error("expected policy publication");
		expect(await read()).toEqual({
			version: 2,
			definition: { marker: "second" },
		});
		await db
			.update(tedis)
			.set({ policyPackId: published.revision.id })
			.where(eq(tedis.id, "tedi-1"));
		const rollback = await rollbackPolicyPackRevision(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			currentRevisionId: published.revision.id,
			targetRevisionId: policy.id,
			publishedBy: "operator",
		});
		if (!rollback.ok) throw new Error("expected policy rollback");
		const restored = { version: 3, definition: trustPolicy.definition };
		expect(await read()).toEqual(restored);
		await setPolicyStatus(rollback.revision.id, "archived");
		expect(await read()).toBeNull();
		await setPolicyStatus(rollback.revision.id, "active");
		expect(await read()).toEqual(restored);
	});

	it("preserves the source and pin on publication and moves the pin on rollback", async () => {
		const { db, engine, tedis } = await setup();
		const second = await publishRuntimeProfileRevision(db, {
			revisionId: "rp-1",
			expectedVersion: 1,
			config: { model: "b" },
		});
		if (!second.ok) throw new Error("expected revision publication");
		expect(await getRuntimeProfileById(db, "rp-1")).toMatchObject({
			version: 1,
			config: { model: "a" },
		});
		const readPin = async () => {
			const { rows } = await engine.query<{
				runtime_profile_id: string | null;
			}>("SELECT runtime_profile_id FROM tedis WHERE id = $1", ["tedi-1"]);
			return rows[0]?.runtime_profile_id;
		};
		expect(await readPin()).toBe("rp-1");

		expect(
			await publishRuntimeProfileRevision(db, {
				revisionId: second.revision.id,
				expectedVersion: 1,
				config: { model: "c" },
			}),
		).toEqual({ ok: false, reason: "revision_conflict" });

		await db
			.update(tedis)
			.set({ runtimeProfileId: second.revision.id })
			.where(eq(tedis.id, "tedi-1"));

		const rollback = await rollbackRuntimeProfileRevision(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			currentRevisionId: second.revision.id,
			targetRevisionId: "rp-1",
			expectedVersion: 2,
			publishedBy: "user-1",
		});
		if (!rollback.ok) throw new Error("expected rollback");
		expect(await readPin()).toBe(rollback.revision.id);
	});
});
