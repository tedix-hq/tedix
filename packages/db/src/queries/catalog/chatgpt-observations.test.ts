import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listPublicChatgptObservations } from "./chatgpt-observations";

it("publishes native listing evidence for a disabled connector while respecting removals and private listings", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	for (const [id, status] of [
		["shared", "DISABLED"],
		["removed", "SUPPRESSED"],
	])
		await engine.query(
			`INSERT INTO catalog.app_catalog
			(id, name, connector_type, developer_type, is_discoverable, status, review_status, last_synced_at)
			VALUES ($1, 'Shared connector', 'MCP', 'THIRD_PARTY', false, $2, 'RELEASED', '2026-01-01')`,
			[id, status],
		);
	for (const [id, appId, visibility] of [
		["mail", "shared", "public"],
		["calendar", "shared", "public"],
		["removed", "removed", "public"],
		["private", "shared", "private"],
	] as const) {
		await engine.query(
			`INSERT INTO catalog.app_catalog_store_listings
			(id, catalog_app_id, source, source_app_id, store_url, review_status, last_synced_at, raw_data)
			VALUES ($1, $2, 'chatgpt', $3, $4, 'RELEASED', '2026-01-01', $5::jsonb)`,
			[
				id,
				appId,
				id,
				"https://chatgpt.com/apps/" + id,
				JSON.stringify({
					feedx: {
						visibility,
						searchObservation: {
							name: id,
							checkedAt: "2026-01-01T00:00:00Z",
							matchedCount: 1,
							queryCount: 10,
						},
					},
				}),
			],
		);
	}
	const rows = await listPublicChatgptObservations(db, "feedx", 0, 10);
	expect(
		rows.map((row) => [row.sourceAppId, row.name, row.slug, row.storeUrl]),
	).toEqual([
		["calendar", "calendar", null, "https://chatgpt.com/apps/calendar"],
		["mail", "mail", null, "https://chatgpt.com/apps/mail"],
	]);
});
