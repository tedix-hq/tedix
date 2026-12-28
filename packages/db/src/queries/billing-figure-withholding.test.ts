import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { REPEATS_UNTIL } from "@tedix/api-contract/utils/withheld-billing";
import type { DbClient } from "../client";
import { postgresClientView } from "../core-store/client";
import { configureLogStore } from "../log-stores";
import { LOGS_DB_TABLES } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import { tableDdl } from "../test/schema-ddl";
import {
	findFileOrganization,
	CHANGED_TABLES,
	cleanupGroups,
	compareOriginals,
	countUnkeptRows,
	countRuntimeRecords,
	countWithheldRecords,
	DERIVED_TABLES,
	eventStores,
	listWithheldReplies,
	countBillingConversations,
	nextBillingConversation,
	nextFigureRuns,
	QUOTING_TABLES,
	recordBillingReads,
	withholdConversationEvents,
	withholdDerivedRows,
	withholdHomeEvents,
	withholdQuotedReads,
	withholdSkillFiles,
	withholdSkillRuns,
} from "./billing-figure-withholding";

const NOW = new Date("2026-01-04T00:00:00.000Z");

it("withholds saved figures of a run that read billing, and keeps the originals", async () => {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	await pg.db.run(sql`SET session_replication_role = replica`);
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		LOGS_DB_TABLES.flatMap((table) =>
			tableDdl(table, { foreignKeys: false }),
		).join("\n"),
	);
	sqlite.exec(`INSERT INTO log_partition (id, state, from_ts, to_ts, created_at)
		VALUES ('2026-01-01', 'sealed', '2026-01-01', '2026-01-03', '2026-01-01')`);
	const moved = sqlite.prepare(`INSERT INTO tedi_runtime_events
		(id, organization_id, tedi_id, kind, conversation_id, run_id, payload, runtime_backend, created_at)
		VALUES (?, 'org_a', 'tedi_a', ?, ?, ?, ?, 'tedi-runtime', ?)`);
	const old = (
		id: string,
		kind: string,
		payload: object,
		conversation = "chat",
		run = "run_read",
	) =>
		moved.run(
			id,
			kind,
			conversation,
			run,
			JSON.stringify(payload),
			`2026-01-02 10:00:0${id.slice(0, 1)}`,
		);
	old("0-before", "tool.completed", { result: { sprint: 7 } });
	old("1-call", "tool.started", {
		name: "tedix_mcp_code",
		arguments: { code: "return tools.billing.get_org_usage({})" },
	});
	old("2-result", "tool.completed", { result: { rows: [{ v: 4177 }] } });
	old("3-reply", "message.completed", { content: "You used 4177 so far." });
	old("4-other", "message.completed", { content: "Up 12%" }, "sales", "run_s");
	old(
		"5-lookup",
		"tool.started",
		{
			name: "tedix_mcp_code",
			arguments: { code: 'discover.describe("get_org_usage")' },
		},
		"sales",
		"run_s",
	);

	old(
		"6-receipt",
		"tool.completed",
		{
			result: {
				title: "Import stock",
				settledCharge: { credits: 5288 },
				text: JSON.stringify({ remainingUsd: 52.88, state: "done" }),
			},
		},
		"work",
		"run_w",
	);
	old(
		"7-repeat",
		"message.completed",
		{ content: "Stock is imported. The run cost $52.88." },
		"work",
		"run_w",
	);
	old(
		"8-text",
		"tool.completed",
		{ result: { preview: "Costs: get_cost_drilldown returned USD 52.88." } },
		"x_text",
		"run_x",
	);
	old(
		"8-customer",
		"tool.completed",
		{ result: "Invoice total $64, spent on parts" },
		"work",
		"run_w",
	);

	old(
		"6-plain",
		"tool.completed",
		{
			name: "tedix__get_work_item",
			result: {
				workItemId: "work_a",
				usedPercent: 73,
				comments: [{ body: "Plan usage\n\nCodex\n73%" }],
			},
		},
		"note",
		"run_n",
	);
	old(
		"7-status",
		"tool.completed",
		{ result: { workItemId: "work_b", note: "Coverage is 81%" } },
		"status",
		"run_t",
	);

	for (const [run, source] of [
		["skill_read", "return await tools.billing.get_org_usage({})"],
		["skill_other", "return await tools.work.list({})"],
	]) {
		await pg.db.run(sql`INSERT INTO skill_runs
			(id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, skill_revision, workflow_source, result, started_at)
			VALUES (${run}, 'org_a', 'skill_a', 'tedi_a', ${run}, 'production', 'completed', 1, ${source},
				${JSON.stringify({ total: 6399 })}::jsonb, '2026-01-02 11:00:00')`);
		sqlite
			.prepare(`INSERT INTO skill_run_artifacts (id, run_id, path, content_inline, content_r2_key, created_at)
				VALUES (?, ?, 'steps/read.json', NULL, ?, '2026-01-02 11:00:01')`)
			.run(`${run}_file`, run!, `${run}/bodies/1`);
	}

	// A step of another run saved a text that quotes a billing read.
	sqlite
		.prepare(`INSERT INTO skill_run_artifacts (id, run_id, path, content_inline, content_r2_key, created_at)
			VALUES (?, 'skill_other', ?, ?, ?, '2026-01-02 11:00:02')`)
		.run(
			"skill_other_inline",
			"steps/note.json",
			JSON.stringify({ note: "get_org_usage: 4177 credits", status: "open" }),
			null,
		);
	sqlite
		.prepare(`INSERT INTO skill_run_artifacts (id, run_id, path, content_r2_key, created_at)
			VALUES ('skill_other_body', 'skill_other', 'steps/body.json', 'quoting/body', '2026-01-02 11:00:02')`)
		.run();

	const recent = (id: string, kind: string, payload: object) =>
		pg.db.run(sql`INSERT INTO tedi_runtime_events
			(id, organization_id, tedi_id, kind, conversation_id, run_id, payload, runtime_backend, created_at)
			VALUES (${id}, 'org_a', 'tedi_a', ${kind}, 'chat', 'run_echo',
				${JSON.stringify(payload)}::jsonb, 'tedi-runtime', '2026-01-03 09:00:00')`);
	await recent("asked", "message.received", { content: "Is it still 41.77%?" });
	await recent("echo", "message.completed", { content: "Yes, 41.77%." });
	// The same day in the other time form.
	await pg.db.run(sql`INSERT INTO tedi_runtime_events
		(id, organization_id, tedi_id, kind, conversation_id, run_id, payload, runtime_backend, created_at)
		VALUES ('earlier', 'org_a', 'tedi_a', 'message.completed', 'chat', 'run_early',
			${JSON.stringify({ content: "Coverage is 81%" })}::jsonb, 'tedi-runtime', '2026-01-02T09:00:00.000Z')`);
	await recent("plain", "message.completed", { content: "Closed 3 tasks." });
	// So late that the chat no longer holds a figure to repeat.
	await pg.db.run(sql`INSERT INTO tedi_runtime_events
		(id, organization_id, tedi_id, kind, conversation_id, run_id, payload, runtime_backend, created_at)
		VALUES ('much_later', 'org_a', 'tedi_a', 'message.completed', 'chat', 'run_later',
			${JSON.stringify({ content: "Coverage is 81%, for $64" })}::jsonb, 'tedi-runtime', ${REPEATS_UNTIL.replace("T", " ")})`);
	await pg.db.run(sql`INSERT INTO tedi_artifacts
		(id, organization_id, tedi_id, kind, name, uri, mime_type, run_id, created_at)
		VALUES ('deliverable', 'org_a', 'tedi_a', 'report', 'Briefing',
			'r2://tedi_a/artifacts/briefing.md', 'text/markdown', 'run_read', '2026-01-02 10:00:05')`);
	await pg.db.run(sql`INSERT INTO kernel_runtime_runs
		(id, organization_id, conversation_id, child_run_id, status, preview, created_at)
		VALUES ('home_run', 'org_a', 'home', 'run_read', 'completed', 'Used 41.77%', '2026-01-02 10:00:05')`);
	await pg.db.run(sql`INSERT INTO kernel_runtime_events
		(id, organization_id, kind, conversation_id, run_id, payload, runtime_backend, created_at)
		VALUES ('home_reply', 'org_a', 'message.completed', 'home', 'home_run',
			${JSON.stringify({ content: "Used 41.77%" })}::jsonb, 'custom', '2026-01-02 10:00:06')`);

	const request = (id: string, status: string) =>
		pg.db.run(sql`INSERT INTO work_interactions
			(id, org_id, work_item_id, kind, status, subject, prompt, creator_type, creator_id, target_type, target_id, resolution_fence, created_at)
			VALUES (${id}, 'org_a', 'work_a', 'question', ${status}, 'Which plan?', 'get_org_usage returned 4177 credits.', 'tedi', 'tedi_a', 'user', 'user_a', ${id}, '2026-01-03T16:00:00.000Z')`);
	await request("closed_request", "resolved");
	const comment = (id: string, body: string, at: string) =>
		pg.db.run(sql`INSERT INTO work_item_comments
			(id, org_id, work_item_id, author_type, author_id, body, created_at)
			VALUES (${id}, 'org_a', 'work_a', 'tedi', 'tedi_a', ${body}, ${at})`);
	await comment("during", "Used 41.77% of it", "2026-01-02T10:03:00.000Z");
	await comment(
		"quoting",
		"Checked today.\nget_org_usage returned 4177 credits.",
		"2026-01-03T15:00:00.000Z",
	);
	await comment("later", "Coverage rose 9%", "2026-01-02T15:00:00.000Z");

	const db = pg.db as unknown as DbClient;
	configureLogStore(
		db,
		{ LOGS_DB: createD1Facade(sqlite) },
		[],
		postgresClientView(db),
	);
	const stores = eventStores(db);
	const [core] = stores;
	await db.run(
		sql`INSERT INTO organizations (id, name, slug) VALUES ('org_a', 'A', 'a')`,
	);
	for (const [key, owner] of [
		["skill_other/bodies/1", "org_a"],
		["orgs/org_a/tedis/x/log.txt", "org_a"],
		["nobody/log.txt", null],
	] as const)
		expect(await findFileOrganization(pg.db, key)).toBe(owner);
	// From here the store's own guards apply, as they do in production.
	await db.run(sql`SET session_replication_role = origin`);
	for (const store of stores)
		for (const kind of ["tool.started", "tool.completed"] as const)
			await recordBillingReads(db, store, kind, { createdAt: "", id: "" }, NOW);
	const conversation = (await nextBillingConversation(db, ""))!;
	const plainNote = (await nextBillingConversation(db, conversation.key))!;
	const { conversations, conversationsLeft } = await countBillingConversations(
		db,
		conversation.key,
	);
	expect(conversations - conversationsLeft).toBe(1);
	expect(plainNote).toMatchObject({ conversationId: "note", reads: {} });
	const receipts = (await nextBillingConversation(db, plainNote.key))!;
	expect(receipts).toMatchObject({
		conversationId: "work",
		figuresSince: null,
		reads: {},
	});
	expect(conversation).toMatchObject({
		conversationId: "chat",
		reads: { run_read: "2026-01-02T10:00:01" },
	});
	const quotedText = (await nextBillingConversation(db, receipts.key))!;
	expect(quotedText.conversationId).toBe("x_text");
	expect(await nextBillingConversation(db, quotedText.key)).toBeNull();
	expect(await nextBillingConversation(db, "", [receipts.key])).toEqual(
		receipts,
	);

	const pass = async (countOnly: boolean) => {
		const options = { now: NOW, countOnly };
		const counts: Record<string, number> = {};
		const add = (name: string, count: number) => {
			counts[name] = (counts[name] ?? 0) + count;
		};
		for (const read of [conversation, plainNote, receipts, quotedText])
			for (const store of stores) {
				const page = await withholdConversationEvents(
					db,
					store,
					read,
					null,
					options,
				);
				add(store.name, page.matched);
			}
		for (const group of cleanupGroups(await nextFigureRuns(db, ""))) {
			for (const table of DERIVED_TABLES)
				add(
					table.table,
					await withholdDerivedRows(
						db,
						table,
						group.runs,
						group.withoutFigures,
						options,
					),
				);
			add(
				"home",
				await withholdHomeEvents(db, core!, group.runs, group.scope, options),
			);
		}
		const skills = await withholdSkillRuns(db, "", options);
		for (const [name, count] of Object.entries(skills.counts)) add(name, count);
		for (const store of stores)
			add(
				`${store.name}:quoting files`,
				(
					await withholdSkillFiles(
						db,
						store,
						"",
						async (key) =>
							key === "quoting/body"
								? '{"usage":"get_org_usage: 4177 credits"}'
								: "{}",
						options,
					)
				).matched,
			);
		for (const table of QUOTING_TABLES)
			add(
				`quoted ${table.table}`,
				(await withholdQuotedReads(db, table, "", options)).matched,
			);
		return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
	};
	expect(await pass(false)).toEqual({
		core: 1,
		LOGS_DB: 6,
		tedi_artifacts: 1,
		kernel_runtime_runs: 1,
		work_item_comments: 1,
		home: 1,
		"core:skill_runs": 1,
		"LOGS_DB:skill_run_artifacts": 1,
		"LOGS_DB:quoting files": 2,
		"quoted work_item_comments": 1,
	});
	expect(
		await db.all(
			sql`SELECT id FROM work_interactions WHERE prompt LIKE '%4177%'`,
		),
	).toEqual([{ id: "closed_request" }]);
	expect(await pass(true)).toEqual({});

	const readable = JSON.stringify([
		sqlite.prepare("SELECT id, payload FROM tedi_runtime_events").all(),
		sqlite.prepare("SELECT content_inline FROM skill_run_artifacts").all(),
		await db.all(sql`SELECT id, payload FROM tedi_runtime_events`),
		await db.all(sql`SELECT preview, metadata FROM kernel_runtime_runs`),
		await db.all(sql`SELECT payload FROM kernel_runtime_events`),
		await db.all(sql`SELECT body FROM work_item_comments`),
	]);
	expect(readable).not.toMatch(/4177|5288|52\.88|73|Yes, 41\.77|Used 41\.77/);
	for (const kept of [
		"sprint",
		"Up 12%",
		"Coverage is 81%",
		"Is it still",
		"Closed 3 tasks",
		"Coverage rose",
	])
		expect(readable).toContain(kept);
	expect(await db.all(sql`SELECT uri FROM tedi_artifacts`)).toEqual([
		{ uri: null },
	]);
	expect(
		await db.all(
			sql`SELECT DISTINCT jsonb_typeof(payload) AS shape FROM tedi_runtime_events`,
		),
	).toEqual([{ shape: "object" }]);
	expect(
		await db.all(
			sql`SELECT id FROM skill_runs WHERE result = '{"total": 6399}'::jsonb`,
		),
	).toEqual([{ id: "skill_other" }]);
	expect(
		sqlite
			.prepare(
				"SELECT id FROM skill_run_artifacts WHERE content_r2_key IS NOT NULL",
			)
			.all(),
	).toEqual([{ id: "skill_other_file" }]);
	expect(await countWithheldRecords(db)).toContainEqual(
		expect.objectContaining({
			source: "LOGS_DB:tedi_runtime_events",
			rows: 6,
			days: ["2026-01-02"],
		}),
	);

	const compareAll = async (maxChars?: number) => {
		const counts: Record<string, number> = {};
		let after = "";
		for (;;) {
			const page = await compareOriginals(db, after, maxChars);
			for (const [key, count] of Object.entries(page.counts))
				counts[key] = (counts[key] ?? 0) + count;
			if (page.next === null) return counts;
			expect(page.next).not.toBe(after);
			after = page.next;
		}
	};
	const compared = await compareAll();
	expect(compared).toMatchObject({
		"LOGS_DB:tedi_runtime_events:originals": 6,
		"core:tedi_runtime_events:originals": 1,
		"core:work_item_comments:originals": 2,
	});
	expect(
		Object.keys(compared).filter((name) => !name.endsWith(":originals")),
	).toEqual([]);
	// Large originals end a page early, and none is passed over.
	expect(await compareAll(1)).toEqual(compared);
	const unkept = async () => {
		let missing = 0;
		for (const table of CHANGED_TABLES)
			missing += (await countUnkeptRows(db, table, "")).missing;
		return missing;
	};
	expect(await unkept()).toBe(0);
	for (const id of ["one", "two"])
		await db.run(sql`INSERT INTO platform_cron_executions
			(id, schedule_id, cron, scheduled_at, started_at, affected_row_counts)
			VALUES (${id}, 'billing-figure-withholding', '*/2 * * * *', ${id}, ${id}, '{"agent_runtime:daily_logs": 2, "core:reads": 9}'::jsonb)`);
	expect(await countRuntimeRecords(db)).toEqual([
		{ source: "agent_runtime:daily_logs", rows: 4 },
	]);
	const originals = JSON.stringify(
		await db.all(sql`SELECT record FROM withheld_records`),
	);
	for (const kept of [
		"4177",
		"5288",
		"52.88",
		"6399",
		"skill_read/bodies/1",
		"Yes, 41.77%",
		"Used 41.77%",
		"briefing.md",
	])
		expect(originals).toContain(kept);
	// Replies are paged by id, so their order in a page says nothing.
	const { replies } = await listWithheldReplies(db, conversation, "");
	expect(replies.toSorted((a, b) => a.day.localeCompare(b.day))).toEqual([
		{ text: "You used 4177 so far.", day: "2026-01-02" },
		{ text: "Yes, 41.77%.", day: "2026-01-03" },
	]);
	// Each way an original can fail its row is told apart.
	await db.batch([
		db.run(sql`DELETE FROM work_item_comments WHERE id = 'during'`),
		db.run(
			sql`UPDATE work_item_comments SET body = ${"Checked today.\nget_org_usage returned 4177 credits."} WHERE id = 'quoting'`,
		),
		db.run(
			sql`UPDATE withheld_records SET record = record - 'payload' WHERE id = 'core:tedi_runtime_events:echo'`,
		),
		db.run(
			sql`DELETE FROM withheld_records WHERE id = 'core:kernel_runtime_runs:home_run'`,
		),
	]);
	expect(await unkept()).toBe(1);
	expect(await compareAll()).toMatchObject({
		"core:work_item_comments:gone": 1,
		"core:work_item_comments:unchanged": 1,
		"core:tedi_runtime_events:broken": 1,
	});
}, 120_000);
