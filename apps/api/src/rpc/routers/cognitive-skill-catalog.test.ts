/**
 * `skills.getForMcp` reads skills as the calling tedi: a tedi loads its own
 * tedi-owned skill without restating its id, and cannot read as another tedi.
 */

import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { auditEvents } from "@tedix/db/schema/audit-events";
import {
	skillEntries,
	skillSchedules,
	skillUsageEvents,
} from "@tedix/db/schema/cognitive";
import { tediRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { policyPacks } from "@tedix/db/schema/control-plane";
import { dispatcherHealthReports } from "@tedix/db/schema/dispatcher-health";
import {
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { projects } from "@tedix/db/schema/projects";
import { readMarks } from "@tedix/db/schema/read-marks";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import {
	skillsGetForMcp,
	skillsGetRetrievalOutcomes,
	skillsListByOrg,
} from "./cognitive-skill-catalog";
import { skillsImprove } from "./cognitive-skill-authoring";
import {
	skillsAuditLowQuality,
	skillsInspectDraftReadMark,
	skillsSweepDraftTtl,
} from "./cognitive-skill-hygiene";

const ORG_ID = "org-fixture";
const CTO_TEDI_ID = "tedi-cto";
const OTHER_TEDI_ID = "tedi-other";

function fixture(waitUntil?: (promise: Promise<unknown>) => void) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			auditEvents,
			skillEntries,
			skillSchedules,
			skillUsageEvents,
			tediRuntimeEvents,
			dispatcherHealthReports,
			policyPacks,
			projects,
			osWorkspaces,
			osWorkspaceResources,
			readMarks,
			tedis,
		),
	);
	sqlite
		.prepare(
			"INSERT INTO skill_entries (id,organization_id,tedi_id,slug,title,content,visibility) VALUES (?,?,?,?,?,?,?)",
		)
		.run(
			"skill-1",
			ORG_ID,
			CTO_TEDI_ID,
			"daily-intake",
			"Daily intake",
			"# Daily intake",
			"private",
		);
	const facade = createD1Facade(sqlite);
	const tedi = (tediId: string, scopes = "tedis:read tedis:write") =>
		createRouterClient(
			{
				auditLowQuality: skillsAuditLowQuality,
				getForMcp: skillsGetForMcp,
				getRetrievalOutcomes: skillsGetRetrievalOutcomes,
				improve: skillsImprove,
				inspectDraftReadMark: skillsInspectDraftReadMark,
				listByOrg: skillsListByOrg,
				sweepDraftTtl: skillsSweepDraftTtl,
			},
			{
				context: {
					db: createDbClient(facade) as BaseContext["db"],
					env: { ENVIRONMENT: "test", DB: facade } as unknown as CloudflareEnv,
					organizationId: ORG_ID,
					waitUntil,
					url: new URL("https://api.tedix.test/rpc/skills/getForMcp"),
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": tediId,
						"X-Tedix-Tedi-Scopes": scopes,
					}),
				} as BaseContext,
			},
		);
	return { tedi, sqlite };
}

describe("skills.getRetrievalOutcomes", () => {
	it("returns only counts for the calling tedi and does not expose another tenant's skill", async () => {
		const { tedi, sqlite } = fixture();
		const skillId = "12345678-1234-4234-8234-123456789123";
		sqlite
			.prepare("UPDATE skill_entries SET id = ? WHERE id = 'skill-1'")
			.run(skillId);
		const insert = sqlite.prepare(`
			INSERT INTO tedi_runtime_events
				(id, organization_id, tedi_id, kind, run_id, payload, runtime_backend, created_at)
			VALUES (?, ?, ?, 'context.injected', ?, ?, 'cloudflare', ?)
		`);
		const payload = JSON.stringify({
			source: "skill-retrieval",
			phase: "pre-turn-injection",
			skills: [{ skillId }],
		});
		const createdAt = new Date(Date.now() - 60_000).toISOString();
		insert.run(
			"own-event",
			ORG_ID,
			CTO_TEDI_ID,
			"own-turn",
			payload,
			createdAt,
		);
		insert.run(
			"other-event",
			ORG_ID,
			OTHER_TEDI_ID,
			"other-turn",
			payload,
			createdAt,
		);

		const read = () => tedi(CTO_TEDI_ID).getRetrievalOutcomes({ skillId });
		expect(await read()).toEqual({
			succeeded: 0,
			failed: 0,
			unknown: 1,
			truncated: false,
		});
		sqlite.exec("UPDATE skill_entries SET organization_id = 'another-org'");
		await expect(read()).rejects.toThrow("Skill not found");
	});
});

describe("skills.getForMcp", () => {
	it("confirms the cached revision only while the same skill is active and readable", async () => {
		const { tedi, sqlite } = fixture();
		sqlite.exec(
			"UPDATE skill_entries SET lifecycle_state = 'active', revision = 7 WHERE id = 'skill-1'",
		);
		const input = {
			slug: "daily-intake",
			ifActiveRevision: { id: "skill-1", revision: 7 },
		};
		const read = () => tedi(CTO_TEDI_ID).getForMcp(input);
		expect(await read()).toEqual({ entry: null, unchanged: true });
		expect(await tedi(OTHER_TEDI_ID).getForMcp(input)).toEqual({ entry: null });

		sqlite.exec(
			"UPDATE skill_entries SET lifecycle_state = 'archived' WHERE id = 'skill-1'",
		);
		expect((await read()).entry?.lifecycleState).toBe("archived");

		sqlite.exec(
			"UPDATE skill_entries SET lifecycle_state = 'active', revision = 8, content = 'New rules' WHERE id = 'skill-1'",
		);
		expect((await read()).entry).toMatchObject({
			revision: 8,
			content: "New rules",
		});
	});

	it("does not expose a tedi's private skill to another tedi", async () => {
		const { tedi } = fixture();
		const result = await tedi(OTHER_TEDI_ID).getForMcp({
			slug: "daily-intake",
		});
		expect(result.entry).toBeNull();
	});

	it("rejects a tedi that asks to read as another tedi", async () => {
		const { tedi } = fixture();
		await expect(
			tedi(OTHER_TEDI_ID).getForMcp({
				slug: "daily-intake",
				tediId: CTO_TEDI_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

it("lists drafts without renewing their TTL and marks a directly loaded draft", async () => {
	const { tedi, sqlite } = fixture();
	sqlite.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, visibility, lifecycle_state)
		VALUES ('org-draft', 'org-fixture', 'draft-intake', 'Draft intake', '# Draft intake', 'org', 'draft'),
		       ('org-active', 'org-fixture', 'active-intake', 'Active intake', '# Active intake', 'org', 'active')
	`);
	const client = tedi(CTO_TEDI_ID);
	const inspect = () => client.inspectDraftReadMark({ id: "org-draft" });
	expect(await inspect()).toEqual({ lastReadOn: null });
	const oldDate = "2000-01-01";
	sqlite
		.prepare(
			"INSERT INTO read_marks (organization_id, kind, row_id, last_read_on, updated_at) VALUES (?, 'skill', ?, ?, ?)",
		)
		.run(ORG_ID, "org-draft", oldDate, `${oldDate}T00:00:00.000Z`);
	expect(await inspect()).toEqual({ lastReadOn: oldDate });

	const library = await client.listByOrg({ visibility: "org", summary: true });
	expect(library.entries.map((entry) => entry.id).sort()).toEqual([
		"org-active",
		"org-draft",
	]);
	expect(await inspect()).toEqual({ lastReadOn: oldDate });
	expect(
		sqlite
			.prepare("SELECT row_id FROM read_marks WHERE row_id = 'org-active'")
			.get(),
	).toEqual({ row_id: "org-active" });

	const draft = await client.getForMcp({ id: "org-draft" });
	expect(draft.entry?.id).toBe("org-draft");
	expect(await inspect()).toEqual({
		lastReadOn: new Date().toISOString().slice(0, 10),
	});
});

it("writes summary listing read marks after the response when the request can defer", async () => {
	const deferred: Promise<unknown>[] = [];
	const { tedi, sqlite } = fixture((promise) => deferred.push(promise));
	sqlite.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, visibility, lifecycle_state)
		VALUES ('org-deferred', 'org-fixture', 'deferred-intake', 'Deferred intake', '# Deferred intake', 'org', 'active')
	`);
	const library = await tedi(CTO_TEDI_ID).listByOrg({
		visibility: "org",
		summary: true,
	});
	expect(library.entries.map((entry) => entry.id)).toEqual(["org-deferred"]);
	expect(deferred).toHaveLength(1);
	await Promise.all(deferred);
	expect(
		sqlite
			.prepare("SELECT row_id FROM read_marks WHERE row_id = 'org-deferred'")
			.get(),
	).toEqual({ row_id: "org-deferred" });
});

it("limits read-mark inspection to org-shared drafts and the sweep permission", async () => {
	const { tedi, sqlite } = fixture();
	sqlite.exec(`
		UPDATE skill_entries SET lifecycle_state = 'draft' WHERE id = 'skill-1';
		INSERT INTO skill_entries (id, organization_id, tedi_id, slug, title, content, visibility, lifecycle_state)
		VALUES ('foreign', 'org-other', NULL, 'foreign', 'Foreign', '# Foreign', 'org', 'draft'),
		       ('tedi-draft', 'org-fixture', 'tedi-cto', 'tedi-draft', 'Tedi draft', '# Tedi draft', 'org', 'draft'),
		       ('active', 'org-fixture', NULL, 'active', 'Active', '# Active', 'org', 'active'),
		       ('shared', 'org-fixture', NULL, 'shared', 'Shared', '# Shared', 'org', 'draft')
	`);
	const client = tedi(CTO_TEDI_ID);
	for (const id of ["skill-1", "foreign", "tedi-draft", "active", "missing"]) {
		await expect(client.inspectDraftReadMark({ id })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	}
	await expect(
		tedi(CTO_TEDI_ID, "tedis:read").inspectDraftReadMark({ id: "shared" }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("records a skill.archived event for each skill archived by the quality audit", async () => {
	const { tedi, sqlite } = fixture();
	sqlite.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, lifecycle_state)
		VALUES ('weak-1', 'org-fixture', 'weak-1', 'Weak one', '# Weak one', 'active'),
		       ('weak-2', 'org-fixture', 'weak-2', 'Weak two', '# Weak two', 'active')
	`);
	const client = tedi(CTO_TEDI_ID);
	const events = sqlite.prepare(
		"SELECT organization_id, actor_id, actor_type, resource_type, resource_id, metadata FROM audit_events WHERE action = 'skill.archived' ORDER BY resource_id",
	);
	await client.auditLowQuality({ archive: false, ownership: "baseline" });
	expect(events.all()).toEqual([]);

	const result = await client.auditLowQuality({
		archive: true,
		confirmBulkArchive: true,
		ownership: "baseline",
	});
	expect(result.archivedCount).toBe(2);
	expect(
		events.all().map((row) => ({
			...row,
			metadata: JSON.parse(String(row.metadata)),
		})),
	).toEqual(
		["weak-1", "weak-2"].map((id) => ({
			organization_id: ORG_ID,
			actor_id: CTO_TEDI_ID,
			actor_type: "tedi",
			resource_type: "skill",
			resource_id: id,
			metadata: { reasonCodes: ["UNPROVEN_ACTIVE", "WEAK_DESCRIPTION"] },
		})),
	);
});

it("records a draft TTL archive summary only when the sweep applies", async () => {
	const { tedi, sqlite } = fixture();
	sqlite.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, lifecycle_state, created_at, updated_at)
		VALUES ('expired', 'org-fixture', 'expired', 'Expired', '# Expired', 'draft', '2000-01-01', '2000-01-01')
	`);
	const client = tedi(CTO_TEDI_ID);
	const events = sqlite.prepare(
		"SELECT actor_id, resource_type, metadata FROM audit_events WHERE action = 'skill.archived'",
	);
	expect((await client.sweepDraftTtl({ dryRun: true })).archived).toBe(1);
	expect(events.all()).toEqual([]);

	expect((await client.sweepDraftTtl({ dryRun: false })).archived).toBe(1);
	expect(events.all()).toEqual([
		{
			actor_id: CTO_TEDI_ID,
			resource_type: "skill",
			metadata: JSON.stringify({
				reasonCodes: ["DRAFT_TTL_EXPIRED"],
				skillIds: ["expired"],
			}),
		},
	]);
});

describe("skills.improve title-only edits", () => {
	function scheduledFixture(appId: string | null = null) {
		const result = fixture();
		result.sqlite
			.prepare(
				`UPDATE skill_entries SET content = ?, files = ?, tool_ids = ?,
			 mcp_app_bindings = ?, app_id = ?, lifecycle_state = 'proven',
			 folder_path = 'operations/intake', revision = 7,
			 revision_reasoning = 'Previous revision' WHERE id = 'skill-1'`,
			)
			.run(
				"---\nmetadata:\n  io.modelcontextprotocol/tools: [legacy_missing_tool]\ncapabilities:\n  schedule:\n    cron: '0 9 * * *'\n    enabled: true\n    params: { mode: intake }\n---\n# Daily intake",
				JSON.stringify({ "references/intake.md": "Keep these instructions" }),
				JSON.stringify(["existing-tool", "existing-tool"]),
				JSON.stringify({ legacy_namespace: "original-app" }),
				appId,
			);
		result.sqlite
			.prepare(
				`INSERT INTO skill_schedules
			 (id, organization_id, skill_id, tedi_id, cron, params, enabled,
			  next_fire_at, last_fire_at, last_run_id, last_error,
			  last_budget_blocked_at, last_budget_blocked_reason, last_budget_reset_at,
			  last_budget_admission_class, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				"schedule-1",
				ORG_ID,
				"skill-1",
				CTO_TEDI_ID,
				"0 9 * * *",
				'{"mode":"intake"}',
				"2000-01-01T09:00:00.000Z",
				"1999-12-31T09:00:00.000Z",
				"previous-run",
				"previous error",
				"2000-01-01T09:01:00.000Z",
				"budget exhausted",
				"2000-01-02T00:00:00.000Z",
				"background",
				"1999-12-01T00:00:00.000Z",
				"2000-01-01T09:02:00.000Z",
			);
		return result;
	}

	it.each([null, "original-app"])(
		"preserves the whole overdue schedule and stored bindings with app scope %s",
		async (appId) => {
			const { tedi, sqlite } = scheduledFixture(appId);
			const before = sqlite.prepare("SELECT * FROM skill_entries").get()!;
			const schedule = sqlite.prepare("SELECT * FROM skill_schedules").get();
			const result = await tedi(CTO_TEDI_ID).improve({
				id: "skill-1",
				title: "Intake review",
				revisionReasoning: "Clarify title",
			});
			expect(result.entry.title).toBe("Intake review");
			const after = sqlite.prepare("SELECT * FROM skill_entries").get()!;
			expect(after).toEqual({
				...before,
				title: "Intake review",
				revision: 8,
				revision_reasoning: "Clarify title",
				updated_at: after.updated_at,
			});
			expect(sqlite.prepare("SELECT * FROM skill_schedules").get()).toEqual(
				schedule,
			);
		},
	);

	it("preserves revision reasoning when omitted and does not create a timer", async () => {
		const { tedi, sqlite } = fixture();
		sqlite.exec(
			"UPDATE skill_entries SET revision_reasoning = 'Keep audit' WHERE id = 'skill-1'",
		);
		const result = await tedi(CTO_TEDI_ID).improve({
			id: "skill-1",
			title: "New intake title",
		});
		expect(result.entry.revisionReasoning).toBe("Keep audit");
		expect(sqlite.prepare("SELECT * FROM skill_schedules").all()).toEqual([]);
	});

	it("still rejects substantive content and tool edits without writing either row", async () => {
		const { tedi, sqlite } = scheduledFixture();
		const before = sqlite.prepare("SELECT * FROM skill_entries").get();
		const schedule = sqlite.prepare("SELECT * FROM skill_schedules").get();
		await expect(
			tedi(CTO_TEDI_ID).improve({
				id: "skill-1",
				title: "New title",
				content: "",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			tedi(CTO_TEDI_ID).improve({
				id: "skill-1",
				title: "New title",
				toolSlugs: ["missing_tool"],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(sqlite.prepare("SELECT * FROM skill_entries").get()).toEqual(before);
		expect(sqlite.prepare("SELECT * FROM skill_schedules").get()).toEqual(
			schedule,
		);
	});
});
