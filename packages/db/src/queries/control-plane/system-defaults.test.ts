/**
 * The platform defaults are a database fact, not a compiled-in id.
 *
 * Three UUID literals used to name the system-default runtime profile, policy
 * pack and workspace template set. Publishing a revision mints a NEW row id, so
 * the literals went stale the first time anyone published: in production the
 * policy-pack constant still pointed at v26 while the live head was v27, and
 * every caller that took the hardcoded fallback ran an outdated policy.
 *
 * What these tests pin is that resolution follows the published head of the
 * `system-default` slug, and that it refuses the revisions that are not
 * deployable — a draft, an archived row, or one that was never published.
 */

import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	getSystemDefaultPolicyPack,
	getSystemDefaultRuntimeProfile,
	getSystemDefaultWorkspaceTemplateSet,
} from "./definitions";

async function fixture() {
	const store = await createMigratedPostgres();
	onTestFinished(store.close);
	return store;
}

describe("system-default resolution follows the published head", () => {
	it("ignores a draft and an archived row", async () => {
		const { db, engine } = await fixture();
		// Higher versions exist but none of them is deployable, so the active
		// published v2 stays the default rather than a draft v4 winning on version.
		await engine.exec(`
			INSERT INTO runtime_profiles
				(id, organization_id, name, slug, scope, status, version, config, published_at)
			VALUES
				('rp-v2', NULL, 'System Default', 'system-default', 'system', 'active', 2, '{}', '2026-02-01T00:00:00.000Z'),
				('rp-v3', NULL, 'System Default', 'system-default', 'system', 'archived', 3, '{}', '2026-03-01T00:00:00.000Z'),
				('rp-v4', NULL, 'System Default', 'system-default', 'system', 'draft', 4, '{}', '2026-04-01T00:00:00.000Z');
		`);
		expect((await getSystemDefaultRuntimeProfile(db))?.id).toBe("rp-v2");
	});

	it("never returns an organization-scoped profile that shares the slug", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Org', 'org');
			INSERT INTO runtime_profiles
				(id, organization_id, name, slug, scope, status, version, config, published_at)
			VALUES
				('rp-sys', NULL, 'System Default', 'system-default', 'system', 'active', 1, '{}', '2026-01-01T00:00:00.000Z'),
				('rp-org', 'org-1', 'Theirs', 'system-default', 'organization', 'active', 9, '{}', '2026-05-01T00:00:00.000Z');
		`);
		// The org row has a much higher version. Scope is the boundary, not version.
		expect((await getSystemDefaultRuntimeProfile(db))?.id).toBe("rp-sys");
	});

	it("only accepts a tedi-assignable policy pack target", async () => {
		const { db, engine } = await fixture();
		// v3 is newer but targets something a tedi cannot run under, so the
		// tedi-targeted v2 remains the default.
		await engine.exec(`
			INSERT INTO policy_packs
				(id, organization_id, name, slug, scope, status, version, target, definition, published_at)
			VALUES
				('pp-v2', NULL, 'System Default', 'system-default', 'system', 'active', 2, 'tedi', '{}', '2026-02-01T00:00:00.000Z'),
				('pp-v3', NULL, 'System Default', 'system-default', 'system', 'active', 3, 'organization', '{}', '2026-03-01T00:00:00.000Z');
		`);
		expect((await getSystemDefaultPolicyPack(db))?.id).toBe("pp-v2");
	});

	it("resolves the workspace template set head the same way", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO workspace_template_sets
				(id, organization_id, name, slug, scope, status, version, templates, published_at)
			VALUES
				('wts-v1', NULL, 'System Default', 'system-default', 'system', 'active', 1, '{}', '2026-01-01T00:00:00.000Z'),
				('wts-v2', NULL, 'System Default', 'system-default', 'system', 'active', 2, '{}', '2026-02-01T00:00:00.000Z');
		`);
		expect((await getSystemDefaultWorkspaceTemplateSet(db))?.id).toBe("wts-v2");
	});
});
