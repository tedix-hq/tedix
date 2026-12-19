import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	supersedeSupportDraftInteractions,
	sweepSupersededSupportDraftInteractions,
} from "@tedix/db/queries/work-items/interaction-support-drafts";
import type { DatabaseSync } from "node:sqlite";

function seedOrganizations(sqlite: DatabaseSync, orgs: string[]) {
	for (const org of orgs) {
		sqlite
			.prepare("INSERT INTO organizations(id,name,slug) VALUES (?,?,?)")
			.run(org, org, org);
		// Interactions need a context; this project-less Work Item supplies one.
		sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,'Support','2026-01-01T00:00:00.000Z','test')",
			)
			.run(`${org}:support`, org);
		for (const user of ["author", "robin", "sam"])
			sqlite
				.prepare(
					"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES (?,?,?,?,?,'member','active')",
				)
				.run(`${org}:${user}`, org, user, user, `${user}@example.test`);
	}
}

/** The recipient answers an open draft; the response receipt resolves it. */
function answer(sqlite: DatabaseSync, id: string, org: string, target: string) {
	sqlite
		.prepare(
			"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES (?,?,?,2,'fence','user',?,'Sent','answer',1,'2026-01-02T00:00:00.000Z')",
		)
		.run(`answer:${id}`, org, id, target);
}

function supportFixture() {
	const sqlite = createMigratedSqlite();
	seedOrganizations(sqlite, ["org", "elsewhere"]);
	const insertInteraction = sqlite.prepare(`INSERT INTO work_interactions
		(id,org_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,status,metadata,project_id,work_item_id)
		VALUES (?,?,'question','Draft','Retained source reply','user','author','user',?,'2026-01-01T00:00:00.000Z','open',?,?,?)`);
	const insert = (
		id: string,
		metadata: Record<string, unknown>,
		scope: {
			org?: string;
			target?: string;
			answered?: boolean;
			project?: string;
			workItem?: string;
		} = {},
	) => {
		const { org = "org", target = "robin", project = null } = scope;
		insertInteraction.run(
			id,
			org,
			target,
			JSON.stringify(metadata),
			project,
			project ? null : (scope.workItem ?? `${org}:support`),
		);
		if (scope.answered) answer(sqlite, id, org, target);
	};
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)), insert };
}
const canonical = (ticket: string, version: number) => ({
	source: "support-draft",
	supportTicketId: ticket,
	supportVersion: version,
});
const adapter = (ticket: string, version: number) => ({
	source: "night-source-adapter",
	originalSource: "support-work-draft",
	sourceKey: `support-draft:${ticket}:${version}`,
	supportTicketId: ticket,
	supportVersion: version,
	decisionDeck: { classId: "support.reply", kind: "outbound" },
});
const sweepInput = {
	orgId: "org",
	targetId: "robin",
	now: "2026-10-19T12:00:00.000Z",
	limit: 50,
};

it("expires only eligible drafts older than the canonical winner and retains their history", async () => {
	const { sqlite, db, insert } = supportFixture();
	insert("latest", canonical("ticket", 3));
	insert("older", canonical("ticket", 1));
	insert("adapter-old", { ...adapter("ticket", 2), retained: "evidence" });
	insert("adapter-same", adapter("ticket", 3));
	insert("adapter-newer", adapter("ticket", 4));
	insert("wrong-source", {
		...adapter("ticket", 2),
		originalSource: "other-work",
	});
	insert("wrong-key", {
		...adapter("ticket", 2),
		sourceKey: "support-draft:other:2",
	});
	insert("wrong-kind", {
		...adapter("ticket", 2),
		decisionDeck: { classId: "support.reply", kind: "question" },
	});
	insert("wrong-version-type", {
		...adapter("ticket", 2),
		supportVersion: "2",
	});
	insert("other-ticket", adapter("other", 2));
	insert("other-org", adapter("ticket", 2), { org: "elsewhere" });
	insert("other-user", adapter("ticket", 2), { target: "sam" });
	insert("answered", adapter("ticket", 2), { answered: true });
	insert("manual", { ...canonical("ticket", 1), source: "manual" });
	const input = { ...sweepInput, ticketId: "ticket" };
	expect(
		(await supersedeSupportDraftInteractions(db, input))
			.map((row) => row.id)
			.sort(),
	).toEqual(["adapter-old", "older"]);
	expect(await supersedeSupportDraftInteractions(db, input)).toEqual([]);
	const row = sqlite
		.prepare(
			"SELECT status,version,prompt,metadata FROM work_interactions WHERE id='adapter-old'",
		)
		.get()!;
	expect(row).toMatchObject({
		status: "expired",
		version: 2,
		prompt: "Retained source reply",
	});
	expect(JSON.parse(String(row.metadata))).toMatchObject({
		retained: "evidence",
		supersession: {
			supersededBy: "latest",
			reason: "newer_support_draft",
			at: sweepInput.now,
		},
	});
	expect(await sweepSupersededSupportDraftInteractions(db, sweepInput)).toEqual(
		{ superseded: 0, scanned: 0, hasMore: false },
	);
});

it("bounds eligible candidates and makes progress past already-clean tickets", async () => {
	const { db, insert } = supportFixture();
	insert("00-clean", canonical("clean", 3));
	for (const ticket of ["a", "b", "c"]) {
		insert(`${ticket}-old`, adapter(ticket, 1));
		insert(`${ticket}-new`, canonical(ticket, 3));
	}
	const sweep = () =>
		sweepSupersededSupportDraftInteractions(db, { ...sweepInput, limit: 2 });
	expect(await sweep()).toEqual({ superseded: 2, scanned: 2, hasMore: true });
	expect(await sweep()).toEqual({ superseded: 1, scanned: 1, hasMore: false });
});

it("keeps a project refresh inside that recipient's requested project", async () => {
	const { sqlite, db, insert } = supportFixture();
	for (const project of ["a", "b"])
		sqlite
			.prepare(
				"INSERT INTO projects(id,org_id,key,name,created_at) VALUES (?,'org',?,?,?)",
			)
			.run(project, project, project, sweepInput.now);
	insert("latest", canonical("ticket", 3));
	insert("project-a", adapter("ticket", 1), { project: "a" });
	insert("project-b", adapter("ticket", 1), { project: "b" });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,project_id,title,created_at,admission_spec_revision) VALUES ('work-a','org','a','Support',?,'test')",
		)
		.run(sweepInput.now);
	insert("inherited-project", adapter("ticket", 1), { workItem: "work-a" });
	await sweepSupersededSupportDraftInteractions(db, {
		...sweepInput,
		projectId: "a",
	});
	expect(
		sqlite
			.prepare(
				"SELECT id,status FROM work_interactions WHERE id != 'latest' ORDER BY id",
			)
			.all(),
	).toEqual([
		{ id: "inherited-project", status: "expired" },
		{ id: "project-a", status: "expired" },
		{ id: "project-b", status: "open" },
	]);
});

it("does not overwrite an answer that wins the race between selection and the expiry batch", async () => {
	const { sqlite, insert } = supportFixture();
	insert("old", adapter("ticket", 1));
	insert("latest", canonical("ticket", 3));
	const facade = createD1Facade(sqlite);
	const db = createDbQueryClient(
		new Proxy(facade, {
			get(target, key, receiver) {
				if (key === "batch")
					return async (statements: D1PreparedStatement[]) => {
						answer(sqlite, "old", "org", "robin");
						return target.batch(statements);
					};
				return Reflect.get(target, key, receiver);
			},
		}),
	);
	expect(await sweepSupersededSupportDraftInteractions(db, sweepInput)).toEqual(
		{ superseded: 0, scanned: 1, hasMore: false },
	);
	const row = sqlite
		.prepare("SELECT status,metadata FROM work_interactions WHERE id='old'")
		.get()!;
	expect(row.status).toBe("resolved");
	expect(JSON.parse(String(row.metadata)).supersession).toBeUndefined();
});
