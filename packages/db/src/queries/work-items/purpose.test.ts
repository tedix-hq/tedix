import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { workItems } from "../../schema/work-items";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	acceptanceRenewedPurposeExpiry,
	activePurposeContext,
	assertValidWorkItemProject,
	hasActivePurposeContext,
	type PurposeParent,
	resolveWorkItemPurpose,
	workItemPurposeFor,
} from "./purpose";

const NOW = "2026-08-20T12:00:00.000Z";
const FUTURE = "2026-08-27T12:00:00.000Z";
const LAPSED = "2026-08-10T00:00:00.000Z";
const REQUEST = { orgId: "org", now: NOW };
const OBJECTIVE_PARENT = {
	id: "parent",
	objectiveId: "objective",
	workClass: "objective",
	purposeExceptionExpiresAt: null,
	projectId: null,
} satisfies PurposeParent;

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'), ('other','Other','other');
		INSERT INTO tedi_objectives (id,org_id,title,created_at,accountable_owner_type,accountable_owner_id)
		VALUES ('objective','org','Goal','${NOW}','user','person');
		INSERT INTO projects (id,org_id,key,name,objective_id,created_at)
		VALUES ('project','org','FACTORY','Factory','objective','${NOW}');
	`);
	return { db, engine };
}

describe("canonical Work Item purpose", () => {
	it("fails expired operational exceptions and undeclared purpose closed while preserving objective purpose", () => {
		expect(
			hasActivePurposeContext(
				{
					workClass: "hygiene",
					objectiveId: null,
					purposeExceptionExpiresAt: NOW,
				},
				FUTURE,
			),
		).toBe(false);
		expect(
			hasActivePurposeContext(
				{
					workClass: "objective",
					objectiveId: "objective",
					purposeExceptionExpiresAt: null,
				},
				FUTURE,
			),
		).toBe(true);
		// Reversed contract: nullable `work_class` was a read-side migration grace
		// period, never authority to schedule undeclared work.
		expect(
			hasActivePurposeContext(
				{
					workClass: null,
					objectiveId: null,
					purposeExceptionExpiresAt: null,
				},
				FUTURE,
			),
		).toBe(false);
	});

	it("excludes undeclared legacy purpose from the scheduler candidate predicate while admitting objective and live-exception work", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO work_items (id,org_id,title,disposition,objective_id,work_class,purpose_exception_expires_at,created_at,admission_spec_revision) VALUES
				('legacy','org','Legacy','accepted',NULL,NULL,NULL,'${NOW}','test'),
				('objective-linked','org','Objective','accepted','objective','objective',NULL,'${NOW}','test'),
				('objective-orphaned','org','Orphan','accepted',NULL,'objective',NULL,'${NOW}','test'),
				('live-exception','org','Live','accepted',NULL,'hygiene','${FUTURE}','${NOW}','test'),
				('lapsed-exception','org','Lapsed','accepted',NULL,'hygiene','${NOW}','${NOW}','test');
		`);
		const items = coreTable(db, workItems);
		const admissible = await db
			.select({ id: items.id })
			.from(items)
			.where(activePurposeContext(NOW));
		expect(admissible.map((row) => row.id).sort()).toEqual([
			"live-exception",
			"objective-linked",
		]);
	});
	it("returns project metadata only for an existing project in the caller's organization", async () => {
		const { db } = await fixture();
		expect(
			await assertValidWorkItemProject(db, {
				orgId: "org",
				projectId: "project",
			}),
		).toEqual({ key: "FACTORY", objectiveId: "objective" });
		await expect(
			assertValidWorkItemProject(db, { orgId: "org", projectId: "missing" }),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			assertValidWorkItemProject(db, { orgId: "other", projectId: "project" }),
		).rejects.toMatchObject({ code: "wrong_org" });
	});

	it("prefers objective context over an operational exception default", () => {
		expect(
			workItemPurposeFor({
				objectiveId: "objective",
				workClass: "maintenance",
			}),
		).toEqual({ objectiveId: "objective" });
	});

	it("creates a bounded default operational context", () => {
		expect(
			workItemPurposeFor({ workClass: "incident", now: new Date(NOW) }),
		).toEqual({ workClass: "incident", purposeExceptionExpiresAt: FUTURE });
	});

	it.each([
		["project", { project: { objectiveId: "objective" } }],
		["parent", { parent: OBJECTIVE_PARENT }],
	] as const)(
		"inherits %s objective despite operational defaults",
		async (_source, context) => {
			const { db } = await fixture();
			expect(
				await resolveWorkItemPurpose(db, {
					...REQUEST,
					workClass: "maintenance",
					purposeExceptionExpiresAt: FUTURE,
					...context,
				}),
			).toEqual({
				objectiveId: "objective",
				workClass: "objective",
				purposeExceptionExpiresAt: null,
			});
		},
	);

	it("explains how to correct an explicit objective with an expiry", async () => {
		const { db } = await fixture();
		await expect(
			resolveWorkItemPurpose(db, {
				...REQUEST,
				objectiveId: "objective",
				workClass: "maintenance",
				purposeExceptionExpiresAt: FUTURE,
			}),
		).rejects.toMatchObject({
			code: "context_conflict",
			message: expect.stringContaining("Omit --class and --expires"),
		});
	});

	it("rejects conflicting objective sources", async () => {
		const { db } = await fixture();
		await expect(
			resolveWorkItemPurpose(db, {
				...REQUEST,
				objectiveId: "objective",
				project: { objectiveId: "other" },
			}),
		).rejects.toMatchObject({ code: "context_conflict" });
	});

	it("only resolves an explicit objective in the caller's organization", async () => {
		const { db } = await fixture();
		const request = { ...REQUEST, objectiveId: "objective" };
		await expect(resolveWorkItemPurpose(db, request)).resolves.toMatchObject({
			objectiveId: "objective",
			workClass: "objective",
		});
		await expect(
			resolveWorkItemPurpose(db, { ...request, objectiveId: "missing" }),
		).rejects.toMatchObject({ code: "objective_not_found" });
		await expect(
			resolveWorkItemPurpose(db, { ...request, orgId: "other" }),
		).rejects.toMatchObject({ code: "objective_wrong_org" });
	});

	it.each([
		["paused", { objectiveId: "objective" }],
		["completed", { parent: OBJECTIVE_PARENT }],
		["failed", { project: { objectiveId: "objective" } }],
	] as const)("rejects a %s objective", async (status, context) => {
		const { engine, db } = await fixture();
		await engine.query(
			"UPDATE tedi_objectives SET status=$1 WHERE id='objective'",
			[status],
		);
		await expect(
			resolveWorkItemPurpose(db, { ...REQUEST, ...context }),
		).rejects.toMatchObject({ code: "objective_inactive" });
	});

	it("preserves an explicitly bounded operational exception", async () => {
		const { db } = await fixture();
		const expiry = "2026-08-22T12:00:00.000Z";
		expect(
			await resolveWorkItemPurpose(db, {
				...REQUEST,
				workClass: "hygiene",
				purposeExceptionExpiresAt: expiry,
			}),
		).toEqual({
			objectiveId: null,
			workClass: "hygiene",
			purposeExceptionExpiresAt: expiry,
		});
	});

	it("files work into a project without an objective as bounded maintenance", async () => {
		const { db } = await fixture();
		expect(
			await resolveWorkItemPurpose(db, {
				...REQUEST,
				project: { objectiveId: null },
			}),
		).toEqual({
			objectiveId: null,
			workClass: "maintenance",
			purposeExceptionExpiresAt: FUTURE,
		});
	});

	it.each(["2026-08-20T11:00:00.000Z", "2026-10-20T12:00:00.000Z"])(
		"rejects invalid operational expiry %s",
		async (expiry) => {
			const { db } = await fixture();
			await expect(
				resolveWorkItemPurpose(db, {
					...REQUEST,
					workClass: "maintenance",
					purposeExceptionExpiresAt: expiry,
				}),
			).rejects.toMatchObject({ code: "exception_invalid" });
		},
	);

	it("allows a stored lapsed expiry only for a non-purpose update", async () => {
		const { db } = await fixture();
		expect(
			await resolveWorkItemPurpose(db, {
				...REQUEST,
				workClass: "maintenance",
				purposeExceptionExpiresAt: LAPSED,
				allowStoredExpiry: true,
			}),
		).toMatchObject({ purposeExceptionExpiresAt: LAPSED });
	});

	it("prevents a child exception from outliving its parent", async () => {
		const { db } = await fixture();
		await expect(
			resolveWorkItemPurpose(db, {
				...REQUEST,
				workClass: "maintenance",
				purposeExceptionExpiresAt: "2026-08-28T00:00:00.000Z",
				parent: {
					id: "p",
					objectiveId: null,
					workClass: "maintenance",
					purposeExceptionExpiresAt: FUTURE,
					projectId: null,
				},
			}),
		).rejects.toMatchObject({ code: "context_conflict" });
	});
});

describe("acceptance purpose renewal", () => {
	it("sets the default window when operational work had no expiry", () => {
		expect(
			acceptanceRenewedPurposeExpiry(
				{ workClass: "hygiene", purposeExceptionExpiresAt: null },
				null,
				NOW,
			),
		).toBe(FUTURE);
	});

	it("does not shorten an existing window", () => {
		expect(
			acceptanceRenewedPurposeExpiry(
				{
					workClass: "incident",
					purposeExceptionExpiresAt: "2026-09-10T00:00:00.000Z",
				},
				null,
				NOW,
			),
		).toBeNull();
	});

	it.each([
		{
			parentExpiry: "2026-08-22T00:00:00.000Z",
			renewal: "2026-08-22T00:00:00.000Z",
		},
		{ parentExpiry: LAPSED, renewal: null },
	])(
		"keeps renewal within the parent window ending $parentExpiry",
		({ parentExpiry, renewal }) => {
			expect(
				acceptanceRenewedPurposeExpiry(
					{ workClass: "maintenance", purposeExceptionExpiresAt: LAPSED },
					{ workClass: "maintenance", purposeExceptionExpiresAt: parentExpiry },
					NOW,
				),
			).toBe(renewal);
		},
	);

	it.each(["objective", null] as const)(
		"does not grant an operational window for class %s",
		(workClass) => {
			expect(
				acceptanceRenewedPurposeExpiry(
					{ workClass, purposeExceptionExpiresAt: null },
					null,
					NOW,
				),
			).toBeNull();
		},
	);
});
