import { sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { countUnsearchableUploads } from "./unsearchable-uploads-report";

// Whether to fill in older uploads rests on these figures: another
// organization's files or a wrong total would mislead that decision.
it("counts only this organization's active uploads without text", async () => {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	const db = pg.db;
	await db.run(sql`SET session_replication_role = replica`);
	const add = async (
		id: string,
		name: string,
		size: number | null,
		over: {
			org?: string;
			text?: string | null;
			listedIn?: string;
			file?: string;
			output?: string;
			current?: number;
		} = {},
	) => {
		const org = over.org ?? "org-a";
		const metadata = JSON.stringify({
			mimeType: name.endsWith(".pdf") ? "application/pdf" : "",
			...(size === null ? {} : { size }),
		});
		await db.run(sql`INSERT INTO os_workspace_resources
			(id, organization_id, workspace_id, provider_id, connection_scope, resource_type, provider_resource_id, name, metadata, status, created_by_kind, created_by_id)
			VALUES (${id}, ${org}, 'w1', 'tedix', 'tenant', 'file', ${id}, ${name}, ${metadata}, ${over.file ?? "active"}, 'user', 'u')`);
		await db.run(sql`INSERT INTO workspace_output_index
			(id, organization_id, workspace_id, output_id, revision, revision_id, is_current, output_kind, title, status, body_search_text,
				output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, revision_created_at, updated_at)
			VALUES (${id}, ${org}, ${over.listedIn ?? "w1"}, ${id}, 1, ${id}, ${over.current ?? 1}, 'document', 'Renamed', ${over.output ?? "active"}, ${over.text ?? null},
				'user', 'u', '2026-12-01', 'user', 'u', '2026-12-01', '2026-12-01')`);
	};
	await add("pdf-1", "a.pdf", 100);
	await add("pdf-2", "b.pdf", 50, { text: "" });
	await add("pdf-3", "big.pdf", 2_000);
	await add("pdf-4", "moved.pdf", 7, { listedIn: "w2" });
	await add("notes", "notes.md", null);
	await add("photo", "photo.png", 9);
	await add("found", "found.pdf", 9, { text: "words" });
	await add("removed", "removed.pdf", 9, { file: "removed" });
	await add("archived", "archived.pdf", 9, { output: "archived" });
	await add("older", "older.pdf", 9, { current: 0 });
	await add("other", "other.pdf", 9, { org: "org-b" });

	const readable = (name: string, mimeType: string) =>
		mimeType === "application/pdf"
			? { type: "pdf", maxBytes: 1_000 }
			: name.endsWith(".md")
				? { type: "markdown", maxBytes: 500 }
				: null;
	expect(await countUnsearchableUploads(db, "org-a", readable)).toEqual({
		rows: [
			{
				type: "markdown",
				group: "eligible",
				files: 1,
				bytes: 0,
				withoutSize: 1,
				emptyText: 0,
			},
			{
				type: "pdf",
				group: "eligible",
				files: 2,
				bytes: 150,
				withoutSize: 0,
				emptyText: 1,
			},
			{
				type: "pdf",
				group: "moved",
				files: 1,
				bytes: 7,
				withoutSize: 0,
				emptyText: 0,
			},
			{
				type: "pdf",
				group: "too_large",
				files: 1,
				bytes: 2_000,
				withoutSize: 0,
				emptyText: 0,
			},
		],
		complete: true,
	});
});
