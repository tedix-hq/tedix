import { createRouterClient } from "@orpc/server";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { organizations } from "@tedix/db/schema/organizations";
import { workInteractions } from "@tedix/db/schema/work-interactions";
import { expect, it, onTestFinished } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { decisionGraphContractRouter } from "./decision-graph";

it("restricts preview to admins, enforces page/tenant bounds and never writes", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const orgId = "fictional-harbor";
	await db
		.insert(organizations)
		.values({ id: orgId, name: "Harbor", slug: "harbor" });
	await engine.query(
		`INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role) VALUES ('river',$1,'person-river','person-river','river@example.test','member')`,
		[orgId],
	);
	await engine.query(
		`INSERT INTO projects (id, org_id, key, name, created_at)
		 VALUES ('project-a', $1, 'REVIEW', 'Review', '2026-06-01T09:00:00Z')`,
		[orgId],
	);
	await db.insert(workInteractions).values({
		id: "card-a",
		orgId,
		projectId: "project-a",
		kind: "question",
		subject: "Review",
		prompt: "Review",
		creatorType: "system",
		creatorId: "tedix",
		targetType: "user",
		targetId: "person-river",
		createdAt: "2026-06-01T10:00:00Z",
	});
	const client = (role: string, machineScope?: string) =>
		createRouterClient(decisionGraphContractRouter, {
			context: {
				db,
				organizationId: orgId,
				authType: machineScope ? "apikey" : "user",
				apiKey: machineScope
					? { id: "test-key", scopes: [machineScope] }
					: undefined,
				user: { sub: "person-river" },
				userRole: role,
				headers: new Headers(),
				url: new URL("https://api.example.test/rpc"),
				env: {},
			} as BaseContext,
		});
	await expect(client("member").backfillPreview({})).rejects.toThrow();
	await expect(
		client("owner", "mcp:messaging.read").backfillPreview({}),
	).rejects.toThrow();
	const result = await client("owner").backfillPreview({});
	expect(result.scanned).toBe(1);
	expect(result.counts.involves).toBe(1);
	expect(
		(await client("owner", "mcp:memory.admin").backfillPreview({})).counts,
	).toEqual(result.counts);
	await expect(
		client("owner").backfillPreview({ limit: 51 }),
	).rejects.toThrow();
	await expect(
		client("owner").backfillPreview({
			cursor: {
				organizationId: "fictional-ridge",
				phase: "cards",
				afterId: "",
			},
		}),
	).rejects.toThrow("another organization");
	await expect(
		client("owner").backfillPreview({ dryRun: false } as never),
	).rejects.toThrow();
	expect(
		(await engine.query("SELECT count(*)::int AS n FROM decision_edges")).rows,
	).toEqual([{ n: 0 }]);
});
