import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, configureLogStore } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	CommitAliasCountLocationSchema,
	type CommitAliasCountCursor,
} from "@tedix/api-contract/schemas/commit-alias-counts";
import { countCommitAliasPage } from "./commit-alias-counts";

const old = "a".repeat(40);
const canonical = "b".repeat(40);
const repository = "example/project";
const input = { repository, quietHoursUtc: { start: 1, end: 5 } };

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed Attempts directly; admission is outside this suite.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Example','example');`);
	const facade = createD1Facade(sqlite);
	const times: number[] = [];
	const prepare = facade.prepare.bind(facade);
	vi.spyOn(facade, "prepare").mockImplementation((query: string) => {
		const trimmed = query.trim();
		expect(trimmed).toMatch(/^(SELECT|EXPLAIN)\b/i);
		// Skip EXPLAIN plans and observeD1's sampled raw() instance probe ("SELECT 1").
		if (!trimmed.startsWith("EXPLAIN") && trimmed !== "SELECT 1")
			times.push(Date.now());
		return prepare(query);
	});
	return { sqlite, facade, db: createDbClient(facade), times };
}

async function page(
	db: ReturnType<typeof createDbClient>,
	cursor?: CommitAliasCountCursor,
) {
	const result = countCommitAliasPage(db, { ...input, cursor });
	await vi.runAllTimersAsync();
	return result;
}

describe("paced commit alias count", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("resumes bounded pages, counts rows once, classifies locked rows, and never issues writes", async () => {
		vi.useFakeTimers();
		// Exercise observeD1's sampled raw() instance probe deterministically.
		vi.spyOn(Math, "random").mockReturnValue(0);
		vi.spyOn(console, "log").mockImplementation(() => {});
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const f = fixture();
		f.sqlite
			.prepare(
				"INSERT INTO git_commit_aliases(old_sha,new_sha,repository) VALUES (?, ?, ?)",
			)
			.run(old, canonical, repository);
		const insert = f.sqlite.prepare(
			"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at,metadata,runtime_state,outcome,finished_at) VALUES (?,'org','work','tedi','tedi',?,'2026-01-01','2026-01-01',?,?,?,?)",
		);
		for (let i = 0; i < 201; i++)
			insert.run(
				String(i).padStart(3, "0"),
				i + 1,
				JSON.stringify({
					settlement: { commitShas: [old, old] },
					sourceCommit: old,
				}),
				...(i === 200
					? ["running", null, null]
					: ["finished", "succeeded", "2026-01-01"]),
			);
		const first = await page(f.db);
		expect(first).toMatchObject({
			status: "continue",
			locationComplete: false,
			scanned: 200,
			locked: 200,
			unlocked: 0,
		});
		const second = await page(f.db, first.cursor!);
		expect(second).toMatchObject({
			locationComplete: true,
			scanned: 201,
			locked: 200,
			unlocked: 1,
			inFlightAttemptIds: ["200"],
		});
		expect(second.cursor).toMatchObject({
			location: "work_items.metadata",
			after: "",
			scanned: 0,
		});
		for (let i = 1; i < f.times.length; i++)
			expect(f.times[i]! - f.times[i - 1]!).toBeGreaterThanOrEqual(2000);
		const ledgers = info.mock.calls.map(
			([line]) => line as Record<string, unknown>,
		);
		expect(ledgers).toHaveLength(2);
		for (const ledger of ledgers)
			expect(ledger).toMatchObject({
				event: "db.request",
				rowsWritten: 0,
				maxInFlight: 1,
			});
	});

	it("covers nested locations, old-only prefix lookup, observer filters, and every logs partition", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "info").mockImplementation(() => {});
		const f = fixture();
		const logs = fixture();
		const olderLogs = fixture();
		configureLogStore(f.db, {
			LOGS_DB: logs.facade,
			LOGS_DB_2: olderLogs.facade,
		});
		f.sqlite
			.prepare(
				"INSERT INTO git_commit_aliases(old_sha,new_sha,repository) VALUES (?, ?, ?)",
			)
			.run(old, canonical, repository);
		f.sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision,metadata,disposition) VALUES ('observer','org','Example','2026-01-01','test',?,'accepted')",
			)
			.run(
				JSON.stringify({ repositoryObserver: true, event: { beforeSha: old } }),
			);
		f.sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision,metadata,disposition) VALUES ('ordinary','org','Example','2026-01-01','test',?,'accepted')",
			)
			.run(JSON.stringify({ event: { sha: old } }));
		f.sqlite
			.prepare(
				"INSERT INTO kernel_requests(id,organization_id,owner_user_id,source_kind,source_id,snapshot,next_owner,next_action,last_event_id,created_at,updated_at) VALUES ('kernel','org','person','home','source',?,'person','review','event','2026-01-01','2026-01-01')",
			)
			.run(
				JSON.stringify({
					checks: [{ baseSha: old }],
					observations: [{ observedVersion: old }],
				}),
			);
		f.sqlite
			.prepare(
				"INSERT INTO external_agent_attributions(id,organization_id,principal_id,session_id,target_type,target_id,role,occurred_at) VALUES ('commit','org','principal','session','commit',?,'author','2026-01-01')",
			)
			.run(old);
		f.sqlite
			.prepare(
				"INSERT INTO external_agent_attributions(id,organization_id,principal_id,session_id,target_type,target_id,role,occurred_at) VALUES ('execution','org','principal','session','mcp_execution',?,'author','2026-01-01')",
			)
			.run(old);
		logs.sqlite
			.prepare(
				"INSERT INTO external_agent_attributions(id,organization_id,principal_id,session_id,target_type,target_id,role,occurred_at) VALUES ('archived','org','principal','session','commit',?,'author','2026-01-01')",
			)
			.run(old);
		olderLogs.sqlite
			.prepare(
				"INSERT INTO external_agent_attributions(id,organization_id,principal_id,session_id,target_type,target_id,role,occurred_at) VALUES ('older','org','principal','session','commit',?,'author','2026-01-01')",
			)
			.run(old);
		f.sqlite
			.prepare(
				"INSERT INTO external_agent_review_evidence(id,organization_id,execution_attribution_id,subject_principal_id,subject_session_id,reviewer_principal_type,reviewer_principal_id,target_type,target_id,task_family,repository_key,repository_version,risk_level,environment,outcome,score,review_method,evidence_refs,context_hash,occurred_at) VALUES ('review','org','attribution','principal','session','user','person','commit',?,'code','example/project',?,'low','test','success',1,'manual','[\"review\"]','hash','2026-01-01')",
			)
			.run(canonical, `sha:${old}`);
		f.sqlite
			.prepare(
				"INSERT INTO learning_interaction_events(id,organization_id,actor_type,client_event_id,event_kind,scope_kind,scope_id,surface,metadata,occurred_at) VALUES ('old','org','user','old','feedback','work_item','work','test',?,'2026-01-01'), ('new','org','user','new','feedback','work_item','work','test',?,'2026-01-01')",
			)
			.run(
				JSON.stringify({ commitShas: [old.slice(0, 7)] }),
				JSON.stringify({ commitShas: [canonical.slice(0, 7)] }),
			);
		f.sqlite
			.prepare(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,created_at,metadata) VALUES ('decision','org','ordinary','question','open','Example','Example','system','tedix','2026-01-01',?)",
			)
			.run(
				JSON.stringify({
					decisionDeck: { options: [{ effect: { commitSha: old } }] },
				}),
			);
		f.sqlite
			.prepare(
				"INSERT INTO work_item_comments(id,work_item_id,org_id,author_type,body,metadata,created_at) VALUES ('comment','ordinary','org','user','Example',?,'2026-01-01')",
			)
			.run(JSON.stringify({ liveCommitSha: old }));
		f.sqlite
			.prepare(
				"INSERT INTO work_interaction_card_revisions(id,org_id,request_id,revision,body,cause,actor_type,actor_id,created_at,proposal) VALUES ('revision','org','decision',1,'Example','edit','user','person','2026-01-01',?)",
			)
			.run(JSON.stringify({ item: { commitSha: old } }));
		const counts = [];
		let cursor: CommitAliasCountCursor | undefined;
		do {
			const result = await page(f.db, cursor);
			counts.push(result);
			cursor = result.cursor ?? undefined;
		} while (cursor);
		expect(counts).toHaveLength(
			CommitAliasCountLocationSchema.options.length + 2,
		);
		expect(
			counts.find((c) => c.location === "work_items.metadata"),
		).toMatchObject({ unlocked: 1, openObserverWorkItemIds: ["observer"] });
		expect(
			counts.find((c) => c.location === "kernel_requests.snapshot"),
		).toMatchObject({ unlocked: 1 });
		for (const result of counts.filter(
			(c) =>
				![
					"work_attempts.metadata",
					"work_items.metadata",
					"kernel_requests.snapshot",
				].includes(c.location),
		))
			expect(result).toMatchObject({ locked: 1, unlocked: 0 });
		expect(counts.at(-1)?.status).toBe("complete");
	});

	it("stops at an empty seed without reading business tables", async () => {
		vi.useFakeTimers();
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "info").mockImplementation(() => {});
		const f = fixture();
		expect(await page(f.db)).toMatchObject({
			status: "no_aliases",
			cursor: null,
		});
		expect(f.times).toHaveLength(1);
		expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
			event: "commit_alias_count.no_aliases",
			aliases: 0,
		});
	});
});
