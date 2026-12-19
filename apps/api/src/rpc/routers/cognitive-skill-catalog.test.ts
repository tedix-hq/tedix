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
	const db = createDbClient(facade) as BaseContext["db"];
	const tedi = (tediId = CTO_TEDI_ID, scopes = "tedis:read tedis:write") =>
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
					db,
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

it("scopes retrieval outcomes to the calling tedi and organization", async () => {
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
	for (const tediId of [CTO_TEDI_ID, OTHER_TEDI_ID]) {
		insert.run(
			`${tediId}-event`,
			ORG_ID,
			tediId,
			`${tediId}-turn`,
			payload,
			createdAt,
		);
	}

	const client = tedi();
	expect(await client.getRetrievalOutcomes({ skillId })).toEqual({
		succeeded: 0,
		failed: 0,
		unknown: 1,
		truncated: false,
	});
	sqlite.exec("UPDATE skill_entries SET organization_id = 'another-org'");
	await expect(client.getRetrievalOutcomes({ skillId })).rejects.toMatchObject({
		code: "NOT_FOUND",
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
		const client = tedi();
		const read = () => client.getForMcp(input);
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

it("defers active skill read marks and only renews a draft when loaded directly", async () => {
	const deferred: Promise<unknown>[] = [];
	const { tedi, sqlite } = fixture((promise) => deferred.push(promise));
	const oldDate = "2000-01-01";
	sqlite.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, visibility, lifecycle_state)
		VALUES ('org-draft', 'org-fixture', 'draft-intake', 'Draft intake', '# Draft intake', 'org', 'draft'),
		       ('org-active', 'org-fixture', 'active-intake', 'Active intake', '# Active intake', 'org', 'active'),
		       ('foreign', 'org-other', 'foreign', 'Foreign', '# Foreign', 'org', 'draft');
		INSERT INTO read_marks (organization_id, kind, row_id, last_read_on, updated_at)
		VALUES ('org-fixture', 'skill', 'org-draft', '${oldDate}', '${oldDate}T00:00:00.000Z')
	`);
	const client = tedi();
	const inspect = () => client.inspectDraftReadMark({ id: "org-draft" });
	const library = await client.listByOrg({ visibility: "org", summary: true });
	expect(library.entries.map((entry) => entry.id).sort()).toEqual([
		"org-active",
		"org-draft",
	]);
	expect(deferred).not.toHaveLength(0);
	await Promise.all(deferred);
	expect(await inspect()).toEqual({ lastReadOn: oldDate });
	expect(
		sqlite
			.prepare("SELECT row_id FROM read_marks WHERE row_id = 'org-active'")
			.get(),
	).toEqual({ row_id: "org-active" });

	await client.getForMcp({ id: "org-draft" });
	expect(await inspect()).toEqual({
		lastReadOn: new Date().toISOString().slice(0, 10),
	});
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
	const client = tedi();
	for (const id of ["skill-1", "foreign", "tedi-draft", "active"]) {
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
	const client = tedi();
	const events = sqlite.prepare(
		"SELECT resource_id, actor_id FROM audit_events WHERE action = 'skill.archived' ORDER BY resource_id",
	);
	await client.auditLowQuality({ archive: false, ownership: "baseline" });
	expect(events.all()).toEqual([]);

	await client.auditLowQuality({
		archive: true,
		confirmBulkArchive: true,
		ownership: "baseline",
	});
	expect(events.all()).toEqual([
		{ resource_id: "weak-1", actor_id: CTO_TEDI_ID },
		{ resource_id: "weak-2", actor_id: CTO_TEDI_ID },
	]);
});

it("records a draft TTL archive summary only when the sweep applies", async () => {
	const { tedi, sqlite } = fixture();
	sqlite.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, lifecycle_state, created_at, updated_at)
		VALUES ('expired', 'org-fixture', 'expired', 'Expired', '# Expired', 'draft', '2000-01-01', '2000-01-01')
	`);
	const client = tedi();
	const events = sqlite.prepare(
		"SELECT actor_id, resource_type, metadata FROM audit_events WHERE action = 'skill.archived'",
	);
	await client.sweepDraftTtl({ dryRun: true });
	expect(events.all()).toEqual([]);

	await client.sweepDraftTtl({ dryRun: false });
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
	function scheduledFixture() {
		const result = fixture();
		result.sqlite
			.prepare(
				`UPDATE skill_entries SET content = ?, files = ?, tool_ids = ?,
			 mcp_app_bindings = ?, lifecycle_state = 'proven',
			 folder_path = 'operations/intake', revision = 7,
			 revision_reasoning = 'Previous revision' WHERE id = 'skill-1'`,
			)
			.run(
				"---\nmetadata:\n  io.modelcontextprotocol/tools: [legacy_missing_tool]\ncapabilities:\n  schedule:\n    cron: '0 9 * * *'\n    enabled: true\n    params: { mode: intake }\n---\n# Daily intake",
				JSON.stringify({ "references/intake.md": "Keep these instructions" }),
				JSON.stringify(["existing-tool", "existing-tool"]),
				JSON.stringify({ legacy_namespace: "original-app" }),
			);
		result.sqlite.exec(`
			INSERT INTO skill_schedules
				(id, organization_id, skill_id, tedi_id, cron, params, enabled,
				 next_fire_at, last_fire_at, last_run_id, last_error,
				 last_budget_blocked_at, last_budget_blocked_reason, last_budget_reset_at,
				 last_budget_admission_class, created_at, updated_at)
			VALUES ('schedule-1', 'org-fixture', 'skill-1', 'tedi-cto', '0 9 * * *',
				'{"mode":"intake"}', 1, '2000-01-01T09:00:00.000Z',
				'1999-12-31T09:00:00.000Z', 'previous-run', 'previous error',
				'2000-01-01T09:01:00.000Z', 'budget exhausted', '2000-01-02T00:00:00.000Z',
				'background', '1999-12-01T00:00:00.000Z', '2000-01-01T09:02:00.000Z')
		`);
		return result;
	}

	it("preserves the overdue schedule and stored bindings", async () => {
		const { tedi, sqlite } = scheduledFixture();
		sqlite.exec(
			"UPDATE skill_entries SET app_id = 'original-app' WHERE id = 'skill-1'",
		);
		const skillRow = sqlite.prepare("SELECT * FROM skill_entries");
		const scheduleRow = sqlite.prepare("SELECT * FROM skill_schedules");
		const before = skillRow.get();
		const schedule = scheduleRow.get();
		await tedi().improve({
			id: "skill-1",
			title: "Intake review",
			revisionReasoning: "Clarify title",
		});
		expect(skillRow.get()).toEqual({
			...before,
			title: "Intake review",
			revision: 8,
			revision_reasoning: "Clarify title",
			updated_at: expect.any(String),
		});
		expect(scheduleRow.get()).toEqual(schedule);
	});

	it("preserves revision reasoning when omitted and does not create a timer", async () => {
		const { tedi, sqlite } = fixture();
		sqlite.exec(
			"UPDATE skill_entries SET revision_reasoning = 'Keep audit' WHERE id = 'skill-1'",
		);
		const result = await tedi().improve({
			id: "skill-1",
			title: "New intake title",
		});
		expect(result.entry.revisionReasoning).toBe("Keep audit");
		expect(sqlite.prepare("SELECT * FROM skill_schedules").all()).toEqual([]);
	});

	it("still rejects substantive content and tool edits without writing either row", async () => {
		const { tedi, sqlite } = scheduledFixture();
		const client = tedi();
		const skillRow = sqlite.prepare("SELECT * FROM skill_entries");
		const scheduleRow = sqlite.prepare("SELECT * FROM skill_schedules");
		const before = skillRow.get();
		const schedule = scheduleRow.get();
		for (const edit of [{ content: "" }, { toolSlugs: ["missing_tool"] }]) {
			await expect(
				client.improve({ id: "skill-1", title: "New title", ...edit }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(skillRow.get()).toEqual(before);
			expect(scheduleRow.get()).toEqual(schedule);
		}
	});
});
