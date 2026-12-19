import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	announceOsWorkspaceChange,
	getLatestOsWorkspaceEventCursor,
	listOsWorkspaceEventsAfter,
	recordOsWorkspaceEvent,
} from "./os-workspace-events";
import { settleOsGadgetExecutionFromRun } from "./os-workspaces/execution-dispatch";
import { createOsGadgetExecution } from "./os-workspaces/executions";
import { grantOsWorkspaceAccess } from "./os-collaborators/access-grants";
import { updateOsWorkspaceShareLink } from "./os-collaborators/share-links";

async function fixture(withEvents = true) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one'), ('org-2', 'Two', 'two');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
			VALUES ('ws-1', 'org-1', 'One', 'user', 'u1'), ('ws-2', 'org-2', 'Two', 'user', 'u1');
		${withEvents ? "" : "DROP TABLE os_workspace_events;"}
	`);
	return { engine, db };
}

const execution = (id: string, workspaceId: string) => ({
	id,
	organizationId: "org-1",
	workspaceId,
	gadgetId: "gd-1",
	status: "running" as const,
	grantedCapabilities: "[]",
	policyDecision: "{}",
	runId: `run-${id}`,
	createdByKind: "service" as const,
	createdById: "svc",
});

const ws1 = { organizationId: "org-1", workspaceId: "ws-1" };

describe("workspace events", () => {
	it("returns events after a cursor, scoped to one workspace and oldest first", async () => {
		const { db } = await fixture();
		expect(await getLatestOsWorkspaceEventCursor(db, ws1)).toBe(0);
		const first = await recordOsWorkspaceEvent(db, {
			workspaceId: "ws-1",
			kind: "access",
		});
		await recordOsWorkspaceEvent(db, { workspaceId: "ws-2", kind: "runs" });
		const last = await recordOsWorkspaceEvent(db, {
			workspaceId: "ws-1",
			kind: "proposals",
		});
		expect(await getLatestOsWorkspaceEventCursor(db, ws1)).toBe(last);
		expect(
			await listOsWorkspaceEventsAfter(db, {
				...ws1,
				after: 0,
				limit: 10,
			}),
		).toEqual([
			{ cursor: first, kind: "access" },
			{ cursor: last, kind: "proposals" },
		]);
		expect(
			await listOsWorkspaceEventsAfter(db, {
				...ws1,
				after: first,
				limit: 10,
			}),
		).toEqual([{ cursor: last, kind: "proposals" }]);
		expect(
			await listOsWorkspaceEventsAfter(db, {
				organizationId: "org-2",
				workspaceId: "ws-1",
				after: 0,
				limit: 10,
			}),
		).toEqual([]);
		await expect(
			recordOsWorkspaceEvent(db, {
				organizationId: "org-2",
				workspaceId: "ws-1",
				kind: "access",
			}),
		).rejects.toThrow();
	});

	it("bounds each prune and clears the remaining expired events on a later insert", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`
			INSERT INTO os_workspace_events (organization_id, workspace_id, kind, created_at)
			SELECT 'org-2', 'ws-2', 'runs', to_char(
				CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - CASE WHEN n = 1 THEN interval '0' ELSE interval '2 days' END,
				'YYYY-MM-DD HH24:MI:SS'
			)
			FROM generate_series(1, 599) AS backlog(n) ORDER BY n;
		`);
		const countBacklog = async () =>
			(
				await engine.query(
					"SELECT count(*)::int AS count FROM os_workspace_events WHERE workspace_id = 'ws-2'",
				)
			).rows[0];
		const record = () => recordOsWorkspaceEvent(db, { ...ws1, kind: "runs" });

		expect(await record()).toBe(600);
		expect(await countBacklog()).toEqual({ count: 99 });

		let cursor = 600;
		for (let i = 0; i < 99; i++) cursor = await record();
		expect(cursor).toBe(699);
		expect(await countBacklog()).toEqual({ count: 99 });

		expect(await record()).toBe(700);
		expect(
			await listOsWorkspaceEventsAfter(db, {
				organizationId: "org-2",
				workspaceId: "ws-2",
				after: 0,
				limit: 100,
			}),
		).toEqual([{ cursor: 1, kind: "runs" }]);
	});

	it("never fails the change when the hint cannot be written", async () => {
		const { db } = await fixture(false);
		await expect(
			announceOsWorkspaceChange(db, "ws-1", "runs"),
		).resolves.toBeUndefined();
		await expect(
			createOsGadgetExecution(db, execution("a", "ws-1")),
		).resolves.toMatchObject({ id: "a" });
	});

	it("announces runs when a run starts and settles", async () => {
		const { db } = await fixture();
		await createOsGadgetExecution(db, execution("a", "ws-1"));
		await settleOsGadgetExecutionFromRun(db, {
			organizationId: "org-1",
			runId: "run-a",
			status: "completed",
		});
		const events = await listOsWorkspaceEventsAfter(db, {
			...ws1,
			after: 0,
			limit: 10,
		});
		expect(events.map((event) => event.kind)).toEqual(["runs", "runs"]);
		expect(
			await listOsWorkspaceEventsAfter(db, {
				organizationId: "org-2",
				workspaceId: "ws-2",
				after: 0,
				limit: 10,
			}),
		).toEqual([]);
	});

	it("announces access when a share link changes and stays quiet when nothing changed", async () => {
		const { engine, db } = await fixture();
		await engine.exec(
			`INSERT INTO os_workspace_share_links (id, organization_id, workspace_id, creator_user_id, role) VALUES ('l1','org-1','ws-1','u1','use')`,
		);
		const scope = { organizationId: "org-1", workspaceId: "ws-1" };
		await updateOsWorkspaceShareLink(db, {
			...scope,
			linkId: "missing",
			set: { role: "build" },
		});
		expect(await getLatestOsWorkspaceEventCursor(db, ws1)).toBe(0);
		await updateOsWorkspaceShareLink(db, {
			...scope,
			linkId: "l1",
			set: { role: "build" },
		});
		const events = await listOsWorkspaceEventsAfter(db, {
			...ws1,
			after: 0,
			limit: 10,
		});
		expect(events.map((event) => event.kind)).toEqual(["access"]);
		await grantOsWorkspaceAccess(db, { ...scope, edges: [], now: "now" });
		expect(await getLatestOsWorkspaceEventCursor(db, ws1)).toBe(1);
	});
});
