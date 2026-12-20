import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	countTriageQueues,
	declineProposedWorkItem,
	listTriageQueue,
	markWorkItemDuplicate,
	snoozeProposedWorkItem,
} from "./triage";

const ORG = "org-acme";
const NOW = "2026-11-15T12:00:00.000Z";
const LATER = "2026-11-16T12:00:00.000Z";
const actor = { type: "user" as const, id: "fictional-owner" };

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations (id,name,slug) VALUES ($1,'Primary','primary'), ('org-other','Other','other')",
		[ORG],
	);
	await engine.query(
		"INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project-a',$1,'A','Project A',$2)",
		[ORG, NOW],
	);
	const seed = (
		id: string,
		options: {
			org?: string;
			projectId?: string;
			disposition?: string;
			priority?: string;
			createdAt?: string;
		} = {},
	) =>
		engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,priority_level,project_id,created_at,admission_spec_revision) VALUES($1,$2,$3,$4,$5,$6,$7,'test')",
			[
				id,
				options.org ?? ORG,
				id,
				options.disposition ?? "proposed",
				options.priority ?? "normal",
				options.projectId ?? null,
				options.createdAt ?? "2026-11-01T00:00:00.000Z",
			],
		);
	const row = async (id: string) => {
		const {
			rows: [found],
		} = await engine.query<{ disposition: string; metadata: unknown }>(
			"SELECT disposition, metadata FROM work_items WHERE id=$1",
			[id],
		);
		return found;
	};
	return { engine, db, seed, row };
}

it("declines only a proposal, and only with a reason", async () => {
	const { engine, db, seed, row } = await fixture();
	await seed("ask");
	await seed("running", { disposition: "accepted" });
	const base = { orgId: ORG, actor, at: NOW };
	await expect(
		declineProposedWorkItem(db, { ...base, workItemId: "ask", reason: "  " }),
	).rejects.toThrow(/needs a reason/);
	await expect(
		declineProposedWorkItem(db, {
			...base,
			workItemId: "running",
			reason: "Not now",
		}),
	).rejects.toThrow(/Only proposed work/);
	expect((await row("running"))?.disposition).toBe("accepted");
	const declined = await declineProposedWorkItem(db, {
		...base,
		workItemId: "ask",
		reason: "Not this quarter",
	});
	expect(declined).toMatchObject({
		disposition: "cancelled",
		cancelledAt: NOW,
	});
	expect(
		(
			await engine.query(
				"SELECT event_type, payload FROM work_events WHERE work_item_id='ask'",
			)
		).rows.map((event) => ({
			type: event.event_type,
			payload: event.payload,
		})),
	).toMatchObject([
		{
			type: "work.cancelled",
			payload: { reason: "Not this quarter", triageExit: "declined" },
		},
	]);
});

it("marks a duplicate by recording the relation and cancelling together", async () => {
	const { engine, db, seed, row } = await fixture();
	await seed("original", { disposition: "accepted" });
	await seed("copy");
	await seed("gone", { disposition: "cancelled" });
	await seed("finished", { disposition: "completed" });
	await seed("foreign", { org: "org-other" });
	const base = { orgId: ORG, actor, at: NOW, relationId: "relation-1" };
	await expect(
		markWorkItemDuplicate(db, {
			...base,
			workItemId: "copy",
			duplicateOfWorkItemId: "copy",
		}),
	).rejects.toMatchObject({ code: "INVALID_INPUT" });
	await expect(
		markWorkItemDuplicate(db, {
			...base,
			workItemId: "copy",
			duplicateOfWorkItemId: "foreign",
		}),
	).rejects.toThrow(/NOT_FOUND/);
	await expect(
		markWorkItemDuplicate(db, {
			...base,
			workItemId: "copy",
			duplicateOfWorkItemId: "gone",
		}),
	).rejects.toMatchObject({ code: "INVALID_INPUT" });
	expect((await row("copy"))?.disposition).toBe("proposed");
	// An accepted item is not in triage: nothing is cancelled or related.
	await expect(
		markWorkItemDuplicate(db, {
			...base,
			workItemId: "original",
			duplicateOfWorkItemId: "finished",
		}),
	).rejects.toThrow(/Only proposed work/);
	expect(
		(await engine.query("SELECT count(*)::int AS n FROM work_item_relations"))
			.rows[0]?.n,
	).toBe(0);
	const cancelled = await markWorkItemDuplicate(db, {
		...base,
		workItemId: "copy",
		duplicateOfWorkItemId: "original",
	});
	expect(cancelled.disposition).toBe("cancelled");
	expect((await row("original"))?.disposition).toBe("accepted");
	expect(
		(
			await engine.query(
				"SELECT id, org_id, from_work_item_id, to_work_item_id, relation_type FROM work_item_relations",
			)
		).rows,
	).toEqual([
		{
			id: "relation-1",
			org_id: ORG,
			from_work_item_id: "copy",
			to_work_item_id: "original",
			relation_type: "duplicates",
		},
	]);
	expect(
		(
			await engine.query(
				"SELECT payload FROM work_events WHERE work_item_id='copy'",
			)
		).rows[0]?.payload,
	).toMatchObject({
		triageExit: "duplicate",
		duplicateOfWorkItemId: "original",
	});
});

it("snoozes a proposal out of its queue until the wake time, and wakes it early", async () => {
	const { engine, db, seed, row } = await fixture();
	await seed("later");
	await seed("running", { disposition: "accepted" });
	const base = { orgId: ORG, actor, at: NOW };
	await expect(
		snoozeProposedWorkItem(db, {
			...base,
			workItemId: "later",
			until: "2026-11-14T12:00:00.000Z",
		}),
	).rejects.toMatchObject({ code: "INVALID_INPUT" });
	await expect(
		snoozeProposedWorkItem(db, {
			...base,
			workItemId: "running",
			until: LATER,
		}),
	).rejects.toThrow(/Only proposed work/);
	const snoozed = await snoozeProposedWorkItem(db, {
		...base,
		workItemId: "later",
		until: "2026-11-16T13:00:00+01:00",
	});
	expect(snoozed.disposition).toBe("proposed");
	expect(snoozed.metadata).toEqual({ triageSnoozedUntil: LATER });
	await expect(
		snoozeProposedWorkItem(db, {
			...base,
			workItemId: "later",
			until: null,
			expectedWorkItemVersion: snoozed.version - 1,
		}),
	).rejects.toMatchObject({
		code: "NOT_READY",
		message: expect.stringContaining(
			`version ${snoozed.version}, expected ${snoozed.version - 1}`,
		),
	});
	const queue = (now: string) =>
		listTriageQueue(db, { orgId: ORG, projectId: null, now });
	expect((await queue(NOW)).total).toBe(0);
	expect(await countTriageQueues(db, { orgId: ORG, now: NOW })).toEqual({
		queues: [],
		snoozed: 1,
	});
	// The wake time itself puts it back without anyone acting.
	expect((await queue(LATER)).data.map((item) => item.id)).toEqual(["later"]);
	await snoozeProposedWorkItem(db, {
		...base,
		workItemId: "later",
		until: null,
	});
	expect((await row("later"))?.metadata).toEqual({});
	expect((await queue(NOW)).total).toBe(1);
	expect(
		(
			await engine.query(
				"SELECT event_type FROM work_events WHERE work_item_id='later' ORDER BY sequence",
			)
		).rows.map((event) => event.event_type),
	).toEqual(["work.snoozed", "work.woken"]);
});

it("lists proposals per project and organization-wide for work with no project", async () => {
	const { db, seed } = await fixture();
	await seed("unfiled-old", { createdAt: "2026-11-01T00:00:00.000Z" });
	await seed("unfiled-urgent", {
		priority: "urgent",
		createdAt: "2026-11-10T00:00:00.000Z",
	});
	await seed("unfiled-new", { createdAt: "2026-11-12T00:00:00.000Z" });
	await seed("in-project", { projectId: "project-a" });
	await seed("accepted", { disposition: "accepted" });
	await seed("accepted-in-project", {
		projectId: "project-a",
		disposition: "accepted",
	});
	await seed("cancelled", { disposition: "cancelled" });
	await seed("foreign", { org: "org-other" });
	const organization = await listTriageQueue(db, {
		orgId: ORG,
		projectId: null,
		now: NOW,
		limit: 2,
	});
	expect(organization.total).toBe(3);
	expect(organization.data.map((item) => item.id)).toEqual([
		"unfiled-urgent",
		"unfiled-old",
	]);
	const project = await listTriageQueue(db, {
		orgId: ORG,
		projectId: "project-a",
		now: NOW,
	});
	expect(project.data.map((item) => item.id)).toEqual(["in-project"]);
	const counts = await countTriageQueues(db, { orgId: ORG, now: NOW });
	expect(counts.queues.sort((a, b) => a.count - b.count)).toEqual([
		{ projectId: "project-a", count: 1 },
		{ projectId: null, count: 3 },
	]);
	expect(counts.snoozed).toBe(0);
});
