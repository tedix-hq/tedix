import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	osConnectionSubscriptions,
	osGadgets,
	osGadgetCode,
	osGadgetCodeBlobs,
	osWorkspaceResources,
} from "@tedix/db/schema/os-workspaces";
import { skillRuns } from "@tedix/db/schema/cognitive";
import { WORKSPACE_TEDI_RESOURCE } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import opportunityCardsApp from "../apps/os/dev/demo-pack/opportunity-cards-app.json";
import { demoPackSeedSql } from "./local-demo-pack-seed";

test("demo app code seeds an idempotent blob and a readable revision pointer", () => {
	const db = new Database(":memory:");
	try {
		db.exec("PRAGMA foreign_keys = OFF");
		db.exec(schemaDdl(osGadgetCode, osGadgetCodeBlobs));
		const files = JSON.stringify(opportunityCardsApp);
		const hash = createHash("sha256").update(files).digest("hex");
		const statements = demoPackSeedSql()
			.split("\n")
			.filter(
				(line) =>
					/^INSERT OR IGNORE INTO os_gadget_code(?: |_blobs )/.test(line) &&
					line.includes(hash),
			)
			.join("\n");
		db.exec(statements);
		db.exec(statements);
		expect(
			db.query("SELECT files, files_sha256 FROM os_gadget_code").all(),
		).toEqual([
			{
				files: "",
				files_sha256: hash,
			},
		]);
		expect(
			db
				.query(`SELECT b.files, b.code_length FROM os_gadget_code c
			JOIN os_gadget_code_blobs b ON b.organization_id = c.organization_id AND b.sha256 = c.files_sha256`)
				.all(),
		).toEqual([
			{
				files,
				code_length: Object.values(opportunityCardsApp).reduce(
					(sum, source) => sum + source.length,
					0,
				),
			},
		]);
		expect(
			db.query("SELECT count(*) AS n FROM os_gadget_code_blobs").get(),
		).toEqual({ n: 1 });
	} finally {
		db.close();
	}
});

test("the sample tedi is linked to the sample workspace once", () => {
	const db = new Database(":memory:");
	try {
		db.exec("PRAGMA foreign_keys = OFF");
		db.exec(schemaDdl(osWorkspaceResources));
		const statements = demoPackSeedSql()
			.split("\n")
			.filter((line) =>
				line.startsWith("INSERT OR IGNORE INTO os_workspace_resources "),
			)
			.join("\n");
		db.exec(statements);
		db.exec(statements);
		expect(
			db
				.query(
					"SELECT provider_id, connection_scope, provider_resource_id, name FROM os_workspace_resources WHERE resource_type = ?",
				)
				.all(WORKSPACE_TEDI_RESOURCE.resourceType),
		).toEqual([
			{
				provider_id: WORKSPACE_TEDI_RESOURCE.providerId,
				connection_scope: "tenant",
				provider_resource_id: "00000000-0000-4000-8000-000000000004",
				name: "Local Tedi",
			},
		]);
	} finally {
		db.close();
	}
});

test("the Reddit demo poll feeds the subscribed app", () => {
	const db = new Database(":memory:");
	try {
		db.exec("PRAGMA foreign_keys = OFF");
		db.exec(schemaDdl(osGadgets, osConnectionSubscriptions, skillRuns));
		const seed = demoPackSeedSql()
			.split("\n")
			.filter((line) =>
				/^INSERT OR IGNORE INTO (os_gadgets|os_connection_subscriptions|skill_runs) /.test(
					line,
				),
			)
			.join("\n");
		db.exec(seed);
		db.exec(seed);
		const polls = db
			.query<{ name: string; event_type: string; result: string }, []>(`
			SELECT g.name, s.event_type, r.result
			FROM os_connection_subscriptions s
			JOIN os_gadgets g ON g.id = s.gadget_id
			JOIN skill_runs r ON r.skill_id = s.poll_skill_id AND r.organization_id = s.organization_id
			WHERE s.enabled = 1 AND r.status = 'completed' AND r.completed_at > s.poll_cursor_at
		`)
			.all();
		expect(polls).toMatchObject([
			{ name: "Reddit events", event_type: "post.discovered" },
		]);
		const events = JSON.parse(polls[0]!.result).events;
		expect(events).toHaveLength(8);
		expect(new Set(events.map((event: { id: string }) => event.id)).size).toBe(
			8,
		);
	} finally {
		db.close();
	}
});
