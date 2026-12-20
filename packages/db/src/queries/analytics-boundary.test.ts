import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	listEmbeddedAttentionReviews,
	listEmbeddedProviderActivity,
} from "./analytics";
import { listRecentAnalyticsAuditActivity } from "./analytics-audit/activity";
import { getAnalyticsAppFreshness } from "./analytics-audit/freshness";

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'One', 'one'),
			('org-2', 'Two', 'two');
		INSERT INTO apps (id, organization_id, name, slug) VALUES
			('app-1', 'org-1', 'App One', 'app-one'),
			('app-2', 'org-2', 'App Two', 'app-two');
	`);
	return fixture;
}

describe("analytics query boundary", () => {
	it("limits unfiltered activity to the provider's installations and filters by actor before limiting", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview) VALUES
				('key-1', 'org-1', 'One', 'fixture-1', 'one'), ('key-2', 'org-2', 'Two', 'fixture-2', 'two');
			INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES
				('workspace-1','org-1','One','user','test'), ('workspace-2','org-2','Two','user','test');
			INSERT INTO tedis (id, organization_id, name, slug) VALUES
				('tedi-1','org-1','One','one'), ('tedi-2','org-2','Two','two');
			INSERT INTO provider_installations (
				id, provider_organization_id, provider_app_id, provider_api_key_id,
				external_tenant_id, customer_organization_id, primary_workspace_id,
				primary_tedi_id, allowed_origin, host_tenant_argument,
				host_tenant_namespace, provisioned_by, created_at, updated_at
			) VALUES
				('installation-1', 'org-1', 'app-1', 'key-1', 'tenant-1', 'org-1',
				 'workspace-1', 'tedi-1', 'https://one.example', 'companyId',
				 'one', 'test', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'),
				('installation-2', 'org-2', 'app-2', 'key-2', 'tenant-2', 'org-2',
				 'workspace-2', 'tedi-2', 'https://two.example', 'companyId',
				 'two', 'test', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z');
			INSERT INTO widget_events (
				id, organization_id, app_id, session_id, event_type, metadata, created_at
			) VALUES
				('session-current', 'org-1', 'app-1', 'embed:one', 'embedded_session_started',
				 '{"installationId":"installation-1","hostUserId":"person"}', '2026-09-01T12:00:00.000Z'),
				('session-other-provider', 'org-2', 'app-2', 'embed:two', 'embedded_session_started',
				 '{"installationId":"installation-2","hostUserId":"person"}', '2026-09-01T12:01:00.000Z'),
				('session-other-actor', 'org-1', 'app-1', 'embed:three', 'embedded_session_started',
				 '{"installationId":"installation-1","hostUserId":"someone-else"}', '2026-09-01T13:00:00.000Z');
		`);
		const scope = {
			providerOrganizationId: "org-1",
			from: "2026-09-01T00:00:00.000Z",
			to: "2026-09-02T00:00:00.000Z",
		};
		await expect(
			listEmbeddedProviderActivity(db, { ...scope, limit: 50 }),
		).resolves.toMatchObject([
			{ id: "session-other-actor" },
			{ id: "session-current" },
		]);
		await expect(
			listEmbeddedProviderActivity(db, {
				...scope,
				hostUserId: "person",
				limit: 1,
			}),
		).resolves.toMatchObject([{ id: "session-current" }]);
	});

	it("returns the latest review for each reference within the signed tenant and actor scope", async () => {
		const { db, engine } = await fixture();
		const busy = "attn_0123456789abcdef0123456789abcdef";
		const quiet = "attn_fedcba9876543210fedcba9876543210";
		const actor = {
			installationId: "installation-1",
			tediId: "tedi-1",
			hostOrganizationId: "tenant-1",
			hostUserId: "person",
			origin: "https://one.example",
		};
		const insert = (...params: string[]) =>
			engine.query(
				`
			INSERT INTO widget_events (
				id, organization_id, app_id, session_id, event_type, widget_key, metadata, created_at
			) VALUES ($1, $2, 'app-1', 'session', 'attention_review', $3, $4::jsonb, $5)
		`,
				params,
			);
		const metadata = JSON.stringify(actor);
		await insert(
			"quiet-review",
			"org-1",
			quiet,
			metadata,
			"2026-08-31T03:00:00.000Z",
		);
		// A busy reference used to fill the global row limit before the quiet one was seen.
		for (let n = 0; n < 21; n++) {
			await insert(
				`busy-${n}`,
				"org-1",
				busy,
				metadata,
				`2026-08-31T04:${String(n).padStart(2, "0")}:00.000Z`,
			);
		}
		await insert(
			"other-org",
			"org-2",
			quiet,
			metadata,
			"2026-08-31T05:00:00.000Z",
		);
		await insert(
			"other-actor",
			"org-1",
			quiet,
			JSON.stringify({ ...actor, hostUserId: "someone-else" }),
			"2026-08-31T06:00:00.000Z",
		);

		await expect(
			listEmbeddedAttentionReviews(db, {
				organizationId: "org-1",
				appId: "app-1",
				...actor,
				attentionRefs: [busy, quiet],
			}),
		).resolves.toEqual([
			{ attentionRef: busy, reviewedAt: "2026-08-31T04:20:00.000Z" },
			{ attentionRef: quiet, reviewedAt: "2026-08-31T03:00:00.000Z" },
		]);
	});

	it("keeps audit counts and recent activity tenant-scoped even with matching app and actor", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO audit_events (
				id, organization_id, actor_id, actor_type, action,
				resource_type, resource_id, metadata, timestamp
			) VALUES
				('event-1', 'org-1', 'user-1', 'user', 'mcp.code.execute',
				 'mcp', 'code', '{"appId":"app-1"}', to_timestamp(100)),
				('event-2', 'org-2', 'user-1', 'user', 'mcp.tool.error',
				 'mcp', 'private_tool', '{"appId":"app-1"}', to_timestamp(110));
		`);

		const scope = { organizationId: "org-1", appId: "app-1" };
		await expect(
			getAnalyticsAppFreshness(db, {
				...scope,
				windowStartSeconds: 90,
				windowEndSeconds: 120,
			}),
		).resolves.toMatchObject({
			countsRow: { totalEvents: 1 },
			latestRow: { resourceId: "code" },
		});
		await expect(
			listRecentAnalyticsAuditActivity(db, {
				...scope,
				actorId: "user-1",
				limit: 10,
			}),
		).resolves.toMatchObject([{ resourceId: "code" }]);
	});
});
