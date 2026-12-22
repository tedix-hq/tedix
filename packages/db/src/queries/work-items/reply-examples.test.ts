import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../../query-client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { respondToWorkInteraction } from "./interaction-responses";
import { listReplyExamples } from "./reply-examples";

const QUIET = {
	schema: "tedix.decision-capture.v1",
	triage: { status: "ok", urgency: "later", labels: {}, urgentLabels: [] },
};

async function seed() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
		INSERT INTO organizations(id,name,slug) VALUES('foreign','Foreign','foreign');
		INSERT INTO users(id,email) VALUES('user','user@example.com');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member','org','user','user','user@example.com','active');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member-foreign','foreign','user','user','user@example.com','active');
		INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work','org','Work','completed','hygiene','2026-09-01T00:00:00.000Z','revision-1','2026-08-20T00:00:00.000Z');
		INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work-foreign','foreign','Work','completed','hygiene','2026-09-01T00:00:00.000Z','revision-1','2026-08-20T00:00:00.000Z');
	`);
	function question(
		id: string,
		minute: number,
		{
			org = "org",
			repository = "api" as string | null,
			metadata = {} as Record<string, unknown>,
			prompt = `Agent message ${id}`,
		} = {},
	) {
		return engine.query(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES($1,$2,$3,'question','Question',$4,'system','tedix','user','user',$5,$6)",
			[
				id,
				org,
				org === "org" ? "work" : "work-foreign",
				prompt,
				`2026-08-20T00:${String(minute).padStart(2, "0")}:00.000Z`,
				JSON.stringify({
					...QUIET,
					...(repository ? { repository } : {}),
					...metadata,
				}),
			],
		);
	}

	async function answer(
		id: string,
		body: string,
		metadata: Record<string, JsonValue>,
		{ org = "org" } = {},
	) {
		await respondToWorkInteraction(db, {
			id: `answer-${id}`,
			orgId: org,
			interactionId: id,
			expectedVersion: 1,
			responder: { type: "user", id: "user" },
			responseKind: "answer",
			body,
			resolvesRequest: true,
			metadata,
			now: "2026-08-20T01:00:00.000Z",
		});
	}

	return { db, question, answer };
}

const list = (
	db: DbQueryClient,
	overrides: Partial<Parameters<typeof listReplyExamples>[1]> = {},
) =>
	listReplyExamples(db, {
		orgId: "org",
		targetUserId: "user",
		excludeInteractionId: "current",
		limit: 50,
		...overrides,
	});

describe("listReplyExamples", () => {
	it("ranks OS corrections ahead of newer accepted drafts", async () => {
		const { db, question, answer } = await seed();
		await question("override", 2);
		await answer("override", "No. Prove it live first.", {
			draftOutcome: "replaced",
			source: "os-inbox",
		});
		await question("edited", 3);
		await answer("edited", "Ship it after the smoke test.", {
			draftOutcome: "edited",
			source: "os-inbox",
		});
		await question("accepted", 4);
		await answer("accepted", "Ship it.", {
			draftOutcome: "accepted",
			source: "os-inbox",
		});

		const examples = await list(db);
		expect(examples.map((example) => example.interactionId)).toEqual([
			"edited",
			"override",
			"accepted",
		]);
		expect(examples[1]).toMatchObject({
			replyBody: "No. Prove it live first.",
			draftOutcome: "replaced",
		});
	});

	it("excludes unsourced answers, other schemas, foreign replies and the current question", async () => {
		const { db, question, answer } = await seed();
		await question("unsourced", 3);
		await answer("unsourced", "No source", {});
		await question("other-schema", 4, { metadata: { schema: "other.v1" } });
		await answer("other-schema", "Other", { source: "user-reply" });
		await question("current", 6);
		await answer("current", "Current", { source: "user-reply" });
		await question("foreign", 7, { org: "foreign" });
		await answer(
			"foreign",
			"Foreign",
			{ source: "user-reply" },
			{ org: "foreign" },
		);
		await question("kept", 8);
		await answer("kept", "Kept", {
			source: "user-reply",
			replyClass: "verify",
		});

		expect(await list(db)).toMatchObject([
			{ interactionId: "kept", replyClass: "verify" },
		]);
	});

	it("selects the same-repository example first and bounds its text", async () => {
		const { db, question, answer } = await seed();
		await question("web", 9, { repository: "web" });
		await answer("web", "Web", { source: "user-reply" });
		await question("long", 1, {
			repository: "api",
			prompt: `${"a".repeat(1000)}TAIL`,
		});
		await answer("long", `HEAD${"b".repeat(1000)}`, { source: "user-reply" });

		expect(await list(db, { repository: "api", limit: 1 })).toMatchObject([
			{
				interactionId: "long",
				repository: "api",
				agentTail: `${"a".repeat(596)}TAIL`,
				replyBody: `HEAD${"b".repeat(396)}`,
			},
		]);
	});
});
