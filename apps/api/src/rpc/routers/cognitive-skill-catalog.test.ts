import { createRouterClient } from "@orpc/server";
import {
	skillEntries,
	skillSchedules,
} from "@tedix/db/schema-pg/tables/skills";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
	seedUnchecked,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { userContext } from "../test-context";
import {
	skillsGet,
	skillsGetForMcp,
	skillsGetRetrievalOutcomes,
	skillsListByOrg,
} from "./cognitive-skill-catalog";
import { skillsImprove } from "./cognitive-skill-authoring";
import * as consents from "./mcp-governance-skill-consents";
import {
	skillsAuditLowQuality,
	skillsInspectDraftReadMark,
	skillsSweepDraftTtl,
} from "./cognitive-skill-hygiene";

const { resolveCredentialChain } = vi.hoisted(() => ({
	resolveCredentialChain: vi.fn(),
}));
vi.mock("./connections/policy-resolution", async (load) => ({
	...(await load<object>()),
	resolveCredentialChain,
}));

const ORG_ID = "org-fixture";
const CTO_TEDI_ID = "tedi-cto";
const OTHER_TEDI_ID = "tedi-other";

async function fixture(waitUntil?: (promise: Promise<unknown>) => void) {
	const { db, pg, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, ORG_ID, "org-other", "another-org");
	await seedCoreTedi(db, ORG_ID, CTO_TEDI_ID);
	await seedCoreTedi(db, ORG_ID, OTHER_TEDI_ID);
	await engine.query(
		"INSERT INTO skill_entries (id,organization_id,tedi_id,slug,title,content,visibility) VALUES ($1,$2,$3,$4,$5,$6,$7)",
		[
			"skill-1",
			ORG_ID,
			CTO_TEDI_ID,
			"daily-intake",
			"Daily intake",
			"# Daily intake",
			"private",
		],
	);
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
					env: { ENVIRONMENT: "test" } as unknown as CloudflareEnv,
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
	const rows = async (sql: string) => (await engine.query(sql)).rows;
	return { db, tedi, engine, pg, rows };
}

it("returns only current tool status to a member who can open the skill", async () => {
	const { db, engine } = await fixture();
	await engine.exec(`
		INSERT INTO organization_members (id,organization_id,user_id,email,role,status)
		VALUES ('member','org-fixture','user-1','reader@example.test','member','active');
		INSERT INTO apps (id, organization_id, name, slug) VALUES ('files-app', 'org-fixture', 'Files', 'files');
		INSERT INTO app_tools (id, tool_type_id, title, app_id, tool_id, annotations)
		VALUES ('delete', 'fixture', 'Delete file', 'files-app', 'delete-file', '{"destructiveHint":true}');
		UPDATE skill_entries SET lifecycle_state='active', revision=2, files='{"scripts/workflow.ts":"export function run() {}"}' WHERE id='skill-1';
		INSERT INTO skill_tool_consents
			(id, organization_id, skill_id, skill_revision, tedi_id, workflow_sha256, app_slug, tool_id, namespace, method, mount_digest, account_revision_digest, consented_by, consented_at, expires_at)
			VALUES ('receipt', 'org-fixture', 'skill-1', 2, 'tedi-cto', 'hash', 'files', 'delete-file', 'files', 'delete_file', 'mount', 'account', 'reviewer', '2026-01-01', '2099-01-01');
	`);
	await engine.query("UPDATE skill_entries SET content=$1 WHERE id='skill-1'", [
		"---\ncapabilities:\n  mcp:\n    files: [delete_file]\n  expectedAnnotations:\n    destructive: true\n---",
	]);
	const read = (
		organizationId: string,
		tediId = CTO_TEDI_ID,
		oidcScopes?: string[],
	) =>
		createRouterClient(
			{ get: skillsGet },
			{
				context: {
					...userContext({ db, organizationId, userRole: "member" }),
					oidcScopes,
				},
			},
		).get({ id: "skill-1", consentForTedi: tediId });
	const tool = { namespace: "files", method: "delete_file" };
	expect((await read(ORG_ID)).toolStatuses).toEqual([
		{ ...tool, status: "allowed" },
	]);
	expect((await read(ORG_ID, OTHER_TEDI_ID)).toolStatuses).toEqual([
		{ ...tool, status: "not_allowed" },
	]);
	await engine.exec("UPDATE skill_entries SET revision=3 WHERE id='skill-1'");
	expect((await read(ORG_ID)).toolStatuses).toEqual([
		{ ...tool, status: "ended" },
	]);
	expect(await read("org-other")).toEqual({ entry: null });
	await expect(read(ORG_ID, CTO_TEDI_ID, ["profile"])).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});

it("lets an owner's ordinary Tedix session allow a tool until the skill is edited", async () => {
	const { db, engine } = await fixture();
	await engine.exec(`
		UPDATE organizations SET descope_tenant_id='tenant-1' WHERE id='org-fixture';
		INSERT INTO organization_members (id,organization_id,user_id,email,role,status)
		VALUES ('owner','org-fixture','user-1','owner@example.test','owner','active');
		INSERT INTO apps (id, organization_id, name, slug) VALUES ('files-app', 'org-fixture', 'Files', 'files');
		INSERT INTO apps (id, organization_id, name, slug) VALUES ('source', 'org-fixture', 'Provider', 'file-provider');
		UPDATE apps SET metadata='{"mcpConfig":{"aggregateApps":[{"slug":"file-provider","appId":"source","prefix":"provider"}]}}' WHERE id='files-app';
		INSERT INTO app_tools (id, tool_type_id, title, description, app_id, tool_id, annotations)
		VALUES ('delete', 'fixture', 'Delete file', 'Removes a file for good.', 'source', 'delete-file', '{"destructiveHint":true}');
		UPDATE skill_entries SET lifecycle_state='active', revision=2, files='{"scripts/workflow.ts":"export function run() {}"}' WHERE id='skill-1';
	`);
	await engine.query("UPDATE skill_entries SET content=$1 WHERE id='skill-1'", [
		"---\ncapabilities:\n  mcp:\n    files: [delete_file]\n  expectedAnnotations:\n    destructive: true\n---",
	]);
	resolveCredentialChain.mockResolvedValue({
		selectedCredential: {
			scope: "tenant",
			organizationId: ORG_ID,
			providerId: "files",
			accountRevisionDigest: "b".repeat(64),
		},
	});
	const mount = {
		sourceAppId: "source",
		sourceToolId: "delete-file",
		providerId: "files",
		requestedScopes: [],
		mountDigest: "a".repeat(64),
	};
	const client = (
		claims: Record<string, unknown> = {},
		extra: Partial<BaseContext> = {},
	) =>
		createRouterClient(consents, {
			context: {
				...userContext({
					db,
					organizationId: ORG_ID,
					userRole: "owner",
					userId: "user-1",
					env: {
						ENVIRONMENT: "test",
						MCP_SERVICE: {
							fetch: async (_url: string, init: { body: string }) => {
								const target = JSON.parse(init.body);
								return target.rootAppId === "files-app" &&
									target.mountedToolId === "provider__delete-file"
									? Response.json(mount)
									: new Response(null, { status: 404 });
							},
						},
					} as unknown as CloudflareEnv,
					claims,
				}),
				...extra,
			},
		});
	const review = async (caller = client()) =>
		(
			await caller.listSkillToolConsents({
				skillId: "skill-1",
				reviewForTedi: CTO_TEDI_ID,
			})
		).tools;
	const input = {
		skillId: "skill-1",
		skillRevision: 2,
		tediId: CTO_TEDI_ID,
		namespace: "files",
		method: "delete_file",
		appSlug: "files",
		toolId: "delete-file",
		expectedMountDigest: "a".repeat(64),
		expectedAccountRevision: "b".repeat(64),
		expiresAt: "2099-01-01T00:00:00.000Z",
	};
	// An app's or agent's sign-in stays bounded by its own consented scopes.
	for (const bounded of [
		client({ azp: "client", scope: "apps:write" }),
		client({ azp: "client" }),
		client({}, { oidcScopes: ["apps:read", "apps:write"] }),
		client({}, { browserAgentSeat: {} as BaseContext["browserAgentSeat"] }),
	]) {
		expect((await review(bounded))?.[0]?.accountRevision).toBeNull();
		await expect(bounded.issueSkillToolConsent(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	}
	// These are also MCP tools, so an agent acting for the owner can call them.
	for (const agent of [
		client({}, { externalAgentPrincipalId: "agent-1" }),
		client({}, { ownerHostSessionId: "session-1" }),
		client({}, { tediId: CTO_TEDI_ID }),
	]) {
		for (const denied of [
			() => agent.listSkillToolConsents({ skillId: "skill-1" }),
			() => agent.issueSkillToolConsent(input),
			() => agent.revokeSkillToolConsent({ id: crypto.randomUUID() }),
		])
			await expect(denied()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("active organization owner or admin"),
			});
	}
	expect(resolveCredentialChain).not.toHaveBeenCalled();

	expect(await review()).toMatchObject([
		{
			status: "not_allowed",
			description: "Removes a file for good.",
			accountRevision: "b".repeat(64),
		},
	]);
	const receipt = await client().issueSkillToolConsent(input);
	expect(await review()).toMatchObject([
		{
			status: "allowed",
			consentId: receipt.id,
			account: "files · Default organization account",
		},
	]);
	await engine.exec("UPDATE skill_entries SET revision=3 WHERE id='skill-1'");
	expect(await review()).toMatchObject([{ status: "ended", consentId: null }]);
	await client().revokeSkillToolConsent({ id: receipt.id });
	await engine.exec("UPDATE skill_entries SET revision=2 WHERE id='skill-1'");
	expect(await review()).toMatchObject([{ status: "ended", consentId: null }]);
});

it("scopes retrieval outcomes to the calling tedi and organization", async () => {
	const { tedi, engine } = await fixture();
	const skillId = "12345678-1234-4234-8234-123456789123";
	await engine.query("UPDATE skill_entries SET id = $1 WHERE id = 'skill-1'", [
		skillId,
	]);
	const payload = JSON.stringify({
		source: "skill-retrieval",
		phase: "pre-turn-injection",
		skills: [{ skillId }],
	});
	const createdAt = new Date(Date.now() - 60_000).toISOString();
	for (const tediId of [CTO_TEDI_ID, OTHER_TEDI_ID]) {
		await engine.query(
			`INSERT INTO tedi_runtime_events
				(id, organization_id, tedi_id, kind, run_id, payload, runtime_backend, created_at)
			VALUES ($1, $2, $3, 'context.injected', $4, $5, 'cloudflare', $6)`,
			[`${tediId}-event`, ORG_ID, tediId, `${tediId}-turn`, payload, createdAt],
		);
	}

	const client = tedi();
	expect(await client.getRetrievalOutcomes({ skillId })).toEqual({
		succeeded: 0,
		failed: 0,
		unknown: 1,
		truncated: false,
	});
	await seedUnchecked(
		engine,
		"UPDATE skill_entries SET organization_id = 'another-org'",
	);
	await expect(client.getRetrievalOutcomes({ skillId })).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});

describe("skills.getForMcp", () => {
	it("confirms the cached revision only while the same skill is active and readable", async () => {
		const { tedi, engine } = await fixture();
		await engine.exec(
			"UPDATE skill_entries SET lifecycle_state = 'active', revision = 7 WHERE id = 'skill-1'",
		);
		const input = {
			slug: "daily-intake",
			ifActiveRevision: { id: "skill-1", revision: 7 },
		};
		const client = tedi();
		const read = () => client.getForMcp(input);
		expect(await read()).toEqual({ entry: null, unchanged: true });
		const missing = await client.getForMcp({ slug: "missing-skill" });
		expect(missing).toEqual({
			entry: null,
			hint: expect.stringContaining("skills.list_skills_by_org"),
		});
		expect(await tedi(OTHER_TEDI_ID).getForMcp(input)).toEqual(missing);

		await engine.exec(
			"UPDATE skill_entries SET lifecycle_state = 'archived' WHERE id = 'skill-1'",
		);
		expect((await read()).entry?.lifecycleState).toBe("archived");

		await engine.exec(
			"UPDATE skill_entries SET lifecycle_state = 'active', revision = 8, content = 'New rules' WHERE id = 'skill-1'",
		);
		expect((await read()).entry).toMatchObject({
			revision: 8,
			content: "New rules",
		});
	});

	it("rejects a tedi that asks to read as another tedi", async () => {
		const { tedi } = await fixture();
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
	const { tedi, engine, rows } = await fixture((promise) =>
		deferred.push(promise),
	);
	const oldDate = "2000-01-01";
	await engine.exec(`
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
		await rows("SELECT row_id FROM read_marks WHERE row_id = 'org-active'"),
	).toEqual([{ row_id: "org-active" }]);

	await client.getForMcp({ id: "org-draft" });
	expect(await inspect()).toEqual({
		lastReadOn: new Date().toISOString().slice(0, 10),
	});
});

it("limits read-mark inspection to org-shared drafts and the sweep permission", async () => {
	const { tedi, engine } = await fixture();
	await engine.exec(`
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
	const { tedi, engine, rows } = await fixture();
	await engine.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, lifecycle_state)
		VALUES ('weak-1', 'org-fixture', 'weak-1', 'Weak one', '# Weak one', 'active'),
		       ('weak-2', 'org-fixture', 'weak-2', 'Weak two', '# Weak two', 'active')
	`);
	const client = tedi();
	const events = () =>
		rows(
			"SELECT resource_id, actor_id FROM audit_events WHERE action = 'skill.archived' ORDER BY resource_id",
		);
	await client.auditLowQuality({ archive: false, ownership: "baseline" });
	expect(await events()).toEqual([]);

	await client.auditLowQuality({
		archive: true,
		confirmBulkArchive: true,
		ownership: "baseline",
	});
	expect(await events()).toEqual([
		{ resource_id: "weak-1", actor_id: CTO_TEDI_ID },
		{ resource_id: "weak-2", actor_id: CTO_TEDI_ID },
	]);
});

it("records a draft TTL archive summary only when the sweep applies", async () => {
	const { tedi, engine, rows } = await fixture();
	await engine.exec(`
		INSERT INTO skill_entries (id, organization_id, slug, title, content, lifecycle_state, created_at, updated_at)
		VALUES ('expired', 'org-fixture', 'expired', 'Expired', '# Expired', 'draft', '2000-01-01', '2000-01-01')
	`);
	const client = tedi();
	const events = () =>
		rows(
			"SELECT actor_id, resource_type, metadata FROM audit_events WHERE action = 'skill.archived'",
		);
	await client.sweepDraftTtl({ dryRun: true });
	expect(await events()).toEqual([]);

	await client.sweepDraftTtl({ dryRun: false });
	expect(await events()).toEqual([
		{
			actor_id: CTO_TEDI_ID,
			resource_type: "skill",
			metadata: {
				reasonCodes: ["DRAFT_TTL_EXPIRED"],
				skillIds: ["expired"],
			},
		},
	]);
});

describe("skills.improve title-only edits", () => {
	async function scheduledFixture() {
		const result = await fixture();
		await result.engine.query(
			`UPDATE skill_entries SET content = $1, files = $2, tool_ids = $3,
			 mcp_app_bindings = $4, lifecycle_state = 'proven',
			 folder_path = 'operations/intake', revision = 7,
			 revision_reasoning = 'Previous revision' WHERE id = 'skill-1'`,
			[
				"---\nmetadata:\n  io.modelcontextprotocol/tools: [legacy_missing_tool]\ncapabilities:\n  schedule:\n    cron: '0 9 * * *'\n    enabled: true\n    params: { mode: intake }\n---\n# Daily intake",
				JSON.stringify({ "references/intake.md": "Keep these instructions" }),
				JSON.stringify(["existing-tool", "existing-tool"]),
				JSON.stringify({ legacy_namespace: "original-app" }),
			],
		);
		await result.engine.exec(`
			INSERT INTO skill_schedules
				(id, organization_id, skill_id, tedi_id, cron, params, enabled,
				 next_fire_at, last_fire_at, last_run_id, last_error,
				 last_budget_blocked_at, last_budget_blocked_reason, last_budget_reset_at,
				 last_budget_admission_class, created_at, updated_at)
			VALUES ('schedule-1', 'org-fixture', 'skill-1', 'tedi-cto', '0 9 * * *',
				'{"mode":"intake"}', true, '2000-01-01T09:00:00.000Z',
				'1999-12-31T09:00:00.000Z', 'previous-run', 'previous error',
				'2000-01-01T09:01:00.000Z', 'budget exhausted', '2000-01-02T00:00:00.000Z',
				'background', '1999-12-01T00:00:00.000Z', '2000-01-01T09:02:00.000Z')
		`);
		return result;
	}

	it("preserves the overdue schedule and stored bindings", async () => {
		const { tedi, engine, pg } = await scheduledFixture();
		await seedUnchecked(
			engine,
			"UPDATE skill_entries SET app_id = 'original-app' WHERE id = 'skill-1'",
		);
		const skillRow = async () => (await pg.select().from(skillEntries))[0];
		const scheduleRow = async () => (await pg.select().from(skillSchedules))[0];
		const before = await skillRow();
		const schedule = await scheduleRow();
		await tedi().improve({
			id: "skill-1",
			title: "Intake review",
			revisionReasoning: "Clarify title",
		});
		expect(await skillRow()).toEqual({
			...before,
			title: "Intake review",
			revision: 8,
			revisionReasoning: "Clarify title",
			updatedAt: expect.any(String),
		});
		expect(await scheduleRow()).toEqual(schedule);
	});

	it("preserves revision reasoning when omitted and does not create a timer", async () => {
		const { tedi, engine, rows } = await fixture();
		await engine.exec(
			"UPDATE skill_entries SET revision_reasoning = 'Keep audit' WHERE id = 'skill-1'",
		);
		const result = await tedi().improve({
			id: "skill-1",
			title: "New intake title",
		});
		expect(result.entry.revisionReasoning).toBe("Keep audit");
		expect(await rows("SELECT * FROM skill_schedules")).toEqual([]);
	});

	it("still rejects substantive content and tool edits without writing either row", async () => {
		const { tedi, pg } = await scheduledFixture();
		const client = tedi();
		const skillRow = () => pg.select().from(skillEntries);
		const scheduleRow = () => pg.select().from(skillSchedules);
		const before = await skillRow();
		const schedule = await scheduleRow();
		for (const edit of [{ content: "" }, { toolSlugs: ["missing_tool"] }]) {
			await expect(
				client.improve({ id: "skill-1", title: "New title", ...edit }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(await skillRow()).toEqual(before);
			expect(await scheduleRow()).toEqual(schedule);
		}
	});
});
