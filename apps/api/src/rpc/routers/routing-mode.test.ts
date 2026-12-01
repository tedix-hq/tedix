import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { organizations } from "@tedix/db/schema";
import {
	routingDecisions,
	routingModeSettings,
} from "@tedix/db/schema/routing-mode";
import { workAgentSessions } from "@tedix/db/schema/work-agent-sessions";
import { workInteractions } from "@tedix/db/schema/work-factory";
import {
	workAttemptOutcomes,
	workAttempts,
	workItems,
} from "@tedix/db/schema/work-items";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const member = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/organization-members", () => ({
	getMemberByCanonicalUserId: member,
	getMemberByUserId: member,
}));
import { routingModeRouter } from "./routing-mode";

let sqlite: DatabaseSync;
const context = () =>
	({
		organizationId: "org-a",
		authType: "user",
		db: createDbClient(createD1Facade(sqlite)),
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		url: new URL("https://api.example/rpc/routing-mode"),
		userRole: "admin",
		user: {
			sub: "person",
			dct: "org-a",
			roles: ["admin"],
			permissions: ["settings:manage"],
		},
	}) as BaseContext;
const client = () =>
	createRouterClient(routingModeRouter, { context: context() });

beforeEach(async () => {
	vi.resetAllMocks();
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			organizations,
			auditEvents,
			routingModeSettings,
			routingDecisions,
			workItems,
			workAttempts,
			workAttemptOutcomes,
			workAgentSessions,
			workInteractions,
		),
	);
	const at = new Date().toISOString();
	await context()
		.db.insert(workItems)
		.values([
			{ id: "work-a", orgId: "org-a", title: "Example task", createdAt: at },
			{
				id: "work-b",
				orgId: "org-b",
				title: "Other organization",
				createdAt: at,
			},
		]);
});

it("lets only an owner change the mode and pins on its own organization's Work", async () => {
	member.mockResolvedValue({ status: "active", role: "admin" });
	await expect(
		client().set({ scope: "organization", mode: "economy" }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect((await client().get({})).canEdit).toBe(false);

	member.mockResolvedValue({ status: "active", role: "owner" });
	await client().set({ scope: "organization", mode: "economy" });
	await expect(
		client().set({ scope: "work_item", scopeId: "work-b", mode: "quality" }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const state = await client().set({
		scope: "work_item",
		scopeId: "work-a",
		mode: "quality",
	});
	expect(state.organization.mode).toBe("economy");
	expect(state.pins).toMatchObject([
		{ scope: "work_item", scopeId: "work-a", label: "Example task" },
	]);
	expect(await client().resolve({ workItemId: "work-a" })).toMatchObject({
		mode: "quality",
		source: "work_item",
	});

	await client().set({ scope: "work_item", scopeId: "work-a", mode: null });
	expect(await client().resolve({ workItemId: "work-a" })).toMatchObject({
		mode: "economy",
		source: "organization",
	});
});
