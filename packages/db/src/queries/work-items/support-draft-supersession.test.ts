import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import {
	supersedeSupportDraftInteractions,
	sweepSupersededSupportDraftInteractions,
} from "@tedix/db/queries/work-items/interaction-support-drafts";

async function seedOrganizations(engine: PostgresTestEngine, orgs: string[]) {
	for (const org of orgs) {
		await engine.query(
			"INSERT INTO organizations(id,name,slug) VALUES ($1,$2,$3)",
			[org, org, org],
		);
		// Interactions need a context; this project-less Work Item supplies one.
		await engine.query(
			"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,'Support','2026-01-01T00:00:00.000Z','test')",
			[`${org}:support`, org],
		);
		for (const user of ["author", "robin", "sam"])
			await engine.query(
				"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES ($1,$2,$3,$4,$5,'member','active')",
				[`${org}:${user}`, org, user, user, `${user}@example.test`],
			);
	}
}

/** The recipient answers an open draft; the response receipt resolves it. */
async function answer(
	engine: PostgresTestEngine,
	id: string,
	org: string,
	target: string,
) {
	await engine.query(
		"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES ($1,$2,$3,2,'fence','user',$4,'Sent','answer',true,'2026-01-02T00:00:00.000Z')",
		[`answer:${id}`, org, id, target],
	);
}

async function supportFixture() {
	const { db, engine, url, close } = await createMigratedPostgres();
	onTestFinished(close);
	await seedOrganizations(engine, ["org", "elsewhere"]);
	const insertInteraction = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_interactions
		(id,org_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,status,metadata,project_id,work_item_id)
		VALUES ($1,$2,'question','Draft','Retained source reply','user','author','user',$3,'2026-01-01T00:00:00.000Z','open',$4,$5,$6)`,
			params,
		);
	const insert = async (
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
		await insertInteraction(
			id,
			org,
			target,
			metadata,
			project,
			project ? null : (scope.workItem ?? `${org}:support`),
		);
		if (scope.answered) await answer(engine, id, org, target);
	};
	return { engine, db, url, insert };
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
	const { engine, db, insert } = await supportFixture();
	await insert("latest", canonical("ticket", 3));
	await insert("older", canonical("ticket", 1));
	await insert("adapter-old", {
		...adapter("ticket", 2),
		retained: "evidence",
	});
	await insert("adapter-same", adapter("ticket", 3));
	await insert("adapter-newer", adapter("ticket", 4));
	await insert("wrong-source", {
		...adapter("ticket", 2),
		originalSource: "other-work",
	});
	await insert("wrong-key", {
		...adapter("ticket", 2),
		sourceKey: "support-draft:other:2",
	});
	await insert("wrong-kind", {
		...adapter("ticket", 2),
		decisionDeck: { classId: "support.reply", kind: "question" },
	});
	await insert("wrong-version-type", {
		...adapter("ticket", 2),
		supportVersion: "2",
	});
	await insert("other-ticket", adapter("other", 2));
	await insert("other-org", adapter("ticket", 2), { org: "elsewhere" });
	await insert("other-user", adapter("ticket", 2), { target: "sam" });
	await insert("answered", adapter("ticket", 2), { answered: true });
	await insert("manual", { ...canonical("ticket", 1), source: "manual" });
	const input = { ...sweepInput, ticketId: "ticket" };
	expect(
		(await supersedeSupportDraftInteractions(db, input))
			.map((row) => row.id)
			.sort(),
	).toEqual(["adapter-old", "older"]);
	expect(await supersedeSupportDraftInteractions(db, input)).toEqual([]);
	const {
		rows: [row],
	} = await engine.query<{ status: string; metadata: Record<string, unknown> }>(
		"SELECT status,version,prompt,metadata FROM work_interactions WHERE id='adapter-old'",
	);
	expect(row).toMatchObject({
		status: "expired",
		version: 2,
		prompt: "Retained source reply",
	});
	expect(row?.metadata).toMatchObject({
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
	const { db, insert } = await supportFixture();
	await insert("00-clean", canonical("clean", 3));
	for (const ticket of ["a", "b", "c"]) {
		await insert(`${ticket}-old`, adapter(ticket, 1));
		await insert(`${ticket}-new`, canonical(ticket, 3));
	}
	const sweep = () =>
		sweepSupersededSupportDraftInteractions(db, { ...sweepInput, limit: 2 });
	expect(await sweep()).toEqual({ superseded: 2, scanned: 2, hasMore: true });
	expect(await sweep()).toEqual({ superseded: 1, scanned: 1, hasMore: false });
});

it("keeps a project refresh inside that recipient's requested project", async () => {
	const { engine, db, insert } = await supportFixture();
	for (const project of ["a", "b"])
		await engine.query(
			"INSERT INTO projects(id,org_id,key,name,created_at) VALUES ($1,'org',$2,$3,$4)",
			[project, project, project, sweepInput.now],
		);
	await insert("latest", canonical("ticket", 3));
	await insert("project-a", adapter("ticket", 1), { project: "a" });
	await insert("project-b", adapter("ticket", 1), { project: "b" });
	await engine.query(
		"INSERT INTO work_items(id,org_id,project_id,title,created_at,admission_spec_revision) VALUES ('work-a','org','a','Support',$1,'test')",
		[sweepInput.now],
	);
	await insert("inherited-project", adapter("ticket", 1), {
		workItem: "work-a",
	});
	await sweepSupersededSupportDraftInteractions(db, {
		...sweepInput,
		projectId: "a",
	});
	expect(
		(
			await engine.query(
				"SELECT id,status FROM work_interactions WHERE id != 'latest' ORDER BY id",
			)
		).rows,
	).toEqual([
		{ id: "inherited-project", status: "expired" },
		{ id: "project-a", status: "expired" },
		{ id: "project-b", status: "open" },
	]);
});

it("does not overwrite an answer that wins the race between selection and the expiry batch", async () => {
	const { db, engine, url, insert } = await supportFixture();
	await insert("old", adapter("ticket", 1));
	await insert("latest", canonical("ticket", 3));
	const peer = await createPostgresSessionStore(url);
	const batch = db.batch.bind(db);
	vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
		await answer(peer.engine, "old", "org", "robin");
		return batch(statements);
	});
	try {
		expect(
			await sweepSupersededSupportDraftInteractions(db, sweepInput),
		).toEqual({ superseded: 0, scanned: 1, hasMore: false });
	} finally {
		await peer.close();
	}
	const {
		rows: [row],
	} = await engine.query<{ status: string; metadata: Record<string, unknown> }>(
		"SELECT status,metadata FROM work_interactions WHERE id='old'",
	);
	expect(row?.status).toBe("resolved");
	expect(row?.metadata.supersession).toBeUndefined();
});
