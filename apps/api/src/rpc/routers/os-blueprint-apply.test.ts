import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { hydrateOutputRevision } from "../../services/os-output-revision-body-store";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { BaseContext } from "../orpc";
import { osBlueprintApplyProcedures } from "./os-blueprint-apply";

const mocks = vi.hoisted(() => ({ skill: vi.fn(), tedi: vi.fn() }));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntry: mocks.skill,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));

const blueprintId = "10000000-0000-4000-8000-000000000001";
const revisionId = "10000000-0000-4000-8000-000000000002";
function definition(count = 3) {
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: "Board",
				manifest: {
					entry: "tedix:app/work",
					capabilities: [],
					notes: "{{eventName}}",
				},
			},
		],
		provisioning: {
			version: 1,
			parameters: { eventName: { type: "string" } },
			project: { key: "demo", name: "{{eventName}}" },
			milestones: [
				{ key: "finish", title: "Finish", targetAt: "2030-01-01T12:00:00Z" },
			],
			workItems: Array.from({ length: count }, (_, i) => ({
				key: `card-${i}`,
				title: `Card ${i} for {{eventName}}`,
				description: "Build the fictional demonstration",
				doneWhen: "Fictional result has evidence",
				dependsOn: i ? [`card-${i - 1}`] : [],
				milestone: "finish",
				suggestedOwners: ["A fictional teammate"],
			})),
			documents: [
				{
					key: "guide",
					title: "Join {{eventName}}",
					text: "Open {{workspaceId}} for {{eventName}}",
				},
			],
			schedules: [
				{
					key: "digest",
					name: "Digest",
					cron: "7 9 * * *",
					procedure: "Summarize the fictional board",
				},
			],
		},
	});
}
async function fixture(
	options: {
		count?: number;
		org?: string;
		scopes?: string[];
		definition?: unknown;
	} = {},
) {
	const { db, engine, url } = await createWorkspaceTestCore();
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('fictional-a','Example A','fictional-a'),('fictional-b','Example B','fictional-b'); INSERT INTO tedis(id,organization_id,name,slug) VALUES ('fictional-worker','fictional-a','Worker','worker'); INSERT INTO skill_entries(id,organization_id,title,content) VALUES ('fictional-skill','fictional-a','Skill','Example');",
	);
	const outputStore = workspaceOutputFixture(db, {
		uninitialized: true,
	});
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		ENVIRONMENT: "test",
	} as unknown as CloudflareEnv;
	const context = {
		authType: "apikey",
		organizationId: options.org ?? "fictional-a",
		apiKey: {
			id: "fictional-key",
			scopes: options.scopes ?? [
				"apps:read",
				"apps:write",
				"mcp:memory.read",
				"mcp:memory.write",
				"mcp:work.write",
				"mcp:skills.write",
			],
		},
		env,
		db,
		headers: new Headers(),
		url: new URL("https://fictional.test/rpc"),
	} as BaseContext;
	const blueprint = JSON.stringify(
		options.definition ?? definition(options.count),
	);
	await engine.query(
		"INSERT INTO os_blueprints(id,organization_id,name,status,current_revision_id,created_by_kind,created_by_id,created_at,updated_at) VALUES ($1, 'fictional-a','Example','published',$2,'service','fixture','2030-01-01','2030-01-01')",
		[blueprintId, revisionId],
	);
	await engine.query(
		"INSERT INTO os_blueprint_revisions(id,organization_id,blueprint_id,revision,definition,created_by_kind,created_by_id,created_at) VALUES ($1,'fictional-a',$2,1,$3,'service','fixture','2030-01-01')",
		[revisionId, blueprintId, blueprint],
	);
	const client = createRouterClient(osBlueprintApplyProcedures, {
		context,
		interceptors: [workspaceTestRequest],
	});
	const count = async (table: string) => {
		const query = `SELECT count(*) AS n FROM ${table}`;
		const row =
			table === "os_outputs" || table === "os_output_revisions"
				? outputStore.objectSql.prepare(query).get()
				: (await engine.query(query)).rows[0];
		return Number(row?.n);
	};
	return { client, engine, count, ...outputStore };
}
const input = {
	blueprintId,
	instanceKey: "fictional-instance",
	workspaceName: "Fictional team",
	parameters: { eventName: "Example day" },
};

function boundSchedule(enabled: boolean) {
	const d = definition();
	d.provisioning!.schedules[0]!.skillId = "fictional-skill";
	d.provisioning!.schedules[0]!.enabled = enabled;
	const skill = {
		id: "fictional-skill",
		organizationId: "fictional-a",
		lifecycleState: "active",
		tediId: "fictional-worker",
		files: {
			"scripts/workflow.ts": "export default async () => ({status:'no_work'})",
		},
		content: `---\ncapabilities:\n  schedule:\n    cron: "7 9 * * *"\n    enabled: ${enabled}\n    params: {}\n---\nFictional scheduled work`,
	};
	mocks.skill.mockResolvedValue(skill);
	mocks.tedi.mockResolvedValue({ id: "fictional-worker" });
	return { definition: d, skill };
}

describe("generic blueprint apply", () => {
	it("creates declared outputs once, preserves member edits on instance-key retry and rejects changed parameters", async () => {
		const declared = definition();
		declared.requirements = OsBlueprintDefinitionSchema.parse({
			requirements: {
				version: 1,
				outputs: [
					{ gadget: "Board", kind: "document", title: "Notes", slot: "notes" },
					{ gadget: "Board", kind: "sheet", title: "Data", slot: "data" },
					{
						gadget: "Board",
						kind: "presentation",
						title: "Slides",
						slot: "slides",
					},
				],
			},
		}).requirements;
		const f = await fixture({ definition: declared });
		const bindingsQuery =
			"SELECT slot, provider_resource_id FROM os_workspace_resources WHERE resource_type = 'output' ORDER BY slot";
		const first = await f.client.apply(input);
		const bindings = (
			await f.engine.query<{ slot: string; provider_resource_id: string }>(
				bindingsQuery,
			)
		).rows;
		expect(bindings.map((row) => row.slot)).toEqual([
			"data",
			"notes",
			"slides",
		]);
		const outputId = String(bindings[0]!.provider_resource_id);
		f.objectSql
			.prepare("UPDATE os_outputs SET title = 'Edited title' WHERE id = ?")
			.run(outputId);
		await f.engine.exec("UPDATE work_items SET title='Member edit'");
		const second = await f.client.apply(input);
		expect(second.receipt).toEqual({ ...first.receipt, replayed: true });
		expect(await f.count("projects")).toBe(1);
		expect(await f.count("work_items")).toBe(3);
		expect(await f.count("os_outputs")).toBe(4);
		expect(await f.count("os_output_revisions")).toBe(4);
		expect((await f.engine.query(bindingsQuery)).rows).toEqual(bindings);
		expect(
			f.objectSql
				.prepare("SELECT title FROM os_outputs WHERE id = ?")
				.get(outputId)?.title,
		).toBe("Edited title");
		expect(
			(await f.engine.query("SELECT title FROM work_items LIMIT 1")).rows[0]
				?.title,
		).toBe("Member edit");
		await expect(
			f.client.apply({ ...input, parameters: { eventName: "Different" } }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("previews exact identities and content with no provisioning writes, then writes all rows in one batch", async () => {
		const f = await fixture({ count: 110 });
		const preview = await f.client.previewApply(input);
		expect(await f.count("os_workspaces")).toBe(0);
		expect(await f.count("projects")).toBe(0);
		expect(await f.count("audit_delivery_outbox")).toBe(0);
		await expect(
			f.client.apply({ ...input, expectedPlanSha256: "0".repeat(64) }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const applied = await f.client.apply(input);
		expect(applied.receipt).toEqual(preview.receipt);
		expect(await f.count("work_items")).toBe(110);
		expect(await f.count("os_gadgets")).toBe(1);
		expect(await f.count("os_gadget_revisions")).toBe(1);
		expect(await f.count("work_item_relations")).toBe(109);
		expect(await f.count("work_case_items")).toBe(110);
		expect(
			(
				await f.engine.query(
					"SELECT title,kind,stage,target_resolution_at,accountable_owner_type,accountable_owner_id FROM work_cases",
				)
			).rows,
		).toEqual([
			{
				title: "Finish",
				kind: "other",
				stage: "planning",
				target_resolution_at: "2030-01-01T12:00:00Z",
				accountable_owner_type: "system",
				accountable_owner_id: "tedix",
			},
		]);
		expect(await f.count("os_outputs")).toBe(1);
		expect(await f.count("os_workspace_projects")).toBe(1);
		const item = (
			await f.engine.query<{
				acceptance_contract: { doneLooksLike: string };
				metadata: { suggestedOwners: string[] };
			}>("SELECT * FROM work_items LIMIT 1")
		).rows[0]!;
		expect(item).toMatchObject({
			accountable_owner_id: null,
			accepted_at: null,
			disposition: "proposed",
		});
		expect(item.acceptance_contract.doneLooksLike).toBe(
			"Fictional result has evidence",
		);
		expect(item.metadata.suggestedOwners).toEqual(["A fictional teammate"]);
		// The body is in R2; the object row keeps the pointer and an empty body.
		const doc = f.objectSql
			.prepare(
				"SELECT content, organization_id, content_sha256, content_bytes, body_r2_key FROM os_output_revisions",
			)
			.get()!;
		expect(doc.content).toBe("");
		const { content } = await hydrateOutputRevision({
			content: "",
			organizationId: doc.organization_id,
			contentSha256: doc.content_sha256,
			contentBytes: doc.content_bytes,
			bodyR2Key: doc.body_r2_key,
		} as unknown as OsOutputRevisionRow);
		expect(content).toContain(preview.receipt.workspaceId);
		expect(content).toContain("Example day");
		const schedule = (
			await f.engine.query(
				"SELECT metadata FROM os_workspace_resources WHERE resource_type='schedule_definition'",
			)
		).rows[0]!;
		expect(JSON.parse(String(schedule.metadata))).toMatchObject({
			enabled: false,
			runtimeStatus: "unbound",
		});
	});
	it("handles concurrent identical applies and separates second instances", async () => {
		const f = await fixture();
		const [a, b] = await Promise.all([
			f.client.apply(input),
			f.client.apply(input),
		]);
		expect(a.receipt.workspaceId).toBe(b.receipt.workspaceId);
		expect(await f.count("projects")).toBe(1);
		const second = await f.client.apply({
			...input,
			instanceKey: "second",
			workspaceName: "Another fictional team",
		});
		expect(second.receipt.workspaceId).not.toBe(a.receipt.workspaceId);
		expect(await f.count("projects")).toBe(2);
	});
	it("does not write provisioning or a replay receipt when the object document insert fails", async () => {
		const f = await fixture();
		f.objectSql.exec(
			"CREATE TRIGGER deny_document BEFORE INSERT ON os_output_revisions BEGIN SELECT RAISE(ABORT,'fictional failure'); END",
		);
		await expect(f.client.apply(input)).rejects.toThrow();
		expect(await f.count("os_workspaces")).toBe(1);
		for (const table of [
			"projects",
			"work_items",
			"os_outputs",
			"work_item_relations",
			"os_workspace_resources",
		])
			expect(await f.count(table)).toBe(0);
	});
	it("rolls back a late shared insert failure and reuses retained object documents on retry", async () => {
		const f = await fixture();
		await f.engine.exec(`
			CREATE FUNCTION deny_link() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'fictional shared failure'; END;
			$$;
			CREATE TRIGGER deny_link BEFORE INSERT ON work_case_items
			FOR EACH ROW EXECUTE FUNCTION deny_link();
		`);
		await expect(f.client.apply(input)).rejects.toThrow();
		expect(await f.count("os_workspaces")).toBe(1);
		for (const table of [
			"projects",
			"work_items",
			"work_item_relations",
			"os_workspace_resources",
		])
			expect(await f.count(table)).toBe(0);
		expect(await f.count("os_outputs")).toBe(1);
		expect(await f.count("os_output_revisions")).toBe(1);
		await f.engine.exec("DROP TRIGGER deny_link ON work_case_items");
		const result = await f.client.apply(input);
		expect(result.receipt.replayed).toBe(false);
		expect(await f.count("work_items")).toBe(3);
		expect(await f.count("os_outputs")).toBe(1);
		expect(await f.count("os_output_revisions")).toBe(1);
	});
	it("rejects another tenant's blueprint and incomplete machine scopes", async () => {
		await expect(
			(await fixture({ org: "fictional-b" })).client.apply(input),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			(await fixture({ scopes: ["apps:read", "apps:write"] })).client.apply(
				input,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rejects missing parameters and enabled unbound schedules before writes", async () => {
		await expect(
			(await fixture()).client.previewApply({ ...input, parameters: {} }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const unbound = definition();
		unbound.provisioning!.schedules[0]!.enabled = true;
		const f = await fixture({ definition: unbound });
		await expect(f.client.apply(input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(await f.count("os_workspaces")).toBe(0);
	});
	it("rejects dependency cycles, duplicate template keys and oversized acceptance text", () => {
		const cycle = definition();
		cycle.provisioning!.workItems[0]!.dependsOn = ["card-2"];
		const duplicate = definition();
		duplicate.provisioning!.documents.push({
			...duplicate.provisioning!.documents[0]!,
		});
		const oversized = definition();
		oversized.provisioning!.workItems[0]!.doneWhen = "x".repeat(2001);
		for (const bad of [cycle, duplicate, oversized])
			expect(() => OsBlueprintDefinitionSchema.parse(bad)).toThrow();
	});
	it("creates bound schedules once with the approved enabled state", async () => {
		for (const enabled of [false, true]) {
			const f = await fixture({
				definition: boundSchedule(enabled).definition,
			});
			await f.client.apply(input);
			await f.client.apply(input);
			expect(
				(await f.engine.query("SELECT enabled FROM skill_schedules")).rows,
			).toEqual([{ enabled }]);
		}
	});
	it("rejects bound schedules whose skill is inactive, missing or has a different policy", async () => {
		const { definition: d, skill } = boundSchedule(false);
		const f = await fixture({ definition: d });
		for (const resolved of [
			{ ...skill, lifecycleState: "draft" },
			{ ...skill, content: skill.content.replace("7 9", "8 9") },
			undefined,
		]) {
			mocks.skill.mockResolvedValue(resolved);
			await expect(f.client.apply(input)).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		}
		expect(await f.count("os_workspaces")).toBe(0);
	});
	it("returns CONFLICT from both procedures when the stored schedule differs", async () => {
		const f = await fixture({ definition: boundSchedule(false).definition });
		await f.client.apply(input);
		await f.engine.exec("UPDATE skill_schedules SET cron = '8 9 * * *'");
		for (const procedure of [f.client.previewApply, f.client.apply]) {
			await expect(procedure(input)).rejects.toMatchObject({
				code: "CONFLICT",
				message: "Schedule digest conflicts with an existing schedule",
			});
		}
	});
	it("propagates unexpected schedule lookup failures from both procedures", async () => {
		const f = await fixture({ definition: boundSchedule(false).definition });
		const failure = new Error("fictional skill query failure");
		for (const procedure of [f.client.previewApply, f.client.apply]) {
			mocks.skill.mockRejectedValueOnce(failure);
			await expect(procedure(input)).rejects.toBe(failure);
		}
		expect(await f.count("os_workspaces")).toBe(0);
	});
	it("resolves date offsets and rejects unresolved dates", async () => {
		const d = definition();
		d.provisioning!.parameters.deadline = { type: "string", required: true };
		d.provisioning!.milestones[0]!.targetAt = {
			parameter: "deadline",
			offsetMinutes: -30,
		};
		const f = await fixture({ definition: d });
		const plan = await f.client.previewApply({
			...input,
			parameters: {
				...input.parameters,
				deadline: "2030-02-01T14:00:00+02:00",
			},
		});
		expect(plan.definition.provisioning!.milestones[0]!.targetAt).toBe(
			"2030-02-01T11:30:00.000Z",
		);
		await expect(
			f.client.apply({
				...input,
				parameters: { ...input.parameters, deadline: "yesterday" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
	it("forwards the selected runtime target", async () => {
		const target = "10000000-0000-4000-8000-000000000099";
		const { client } = await fixture();
		const applied = await client.apply({ ...input, tediId: target });
		expect(applied.preflight.targetTediId).toBe(target);
	});
});
