import { DatabaseSync } from "node:sqlite";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { workEvents } from "@tedix/db/schema/work-items";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { canonicalWorkFactoryDdl, schemaDdl } from "@tedix/db/test/schema-ddl";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-items";
import type { BaseContext } from "../../orpc";
import { afterEach, expect, it } from "vite-plus/test";
import { createProcedure } from "./creation-reads";
import { workItemSpecificationActor } from "./specification-policy";
import { applyInboundTrustHeaderHygiene } from "@tedix/worker-kit/request-auth";

const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

it.each(["foreign", "retired"])(
	"rejects a %s bound worker before granting member creation authority",
	async (state) => {
		const { context, db, sqlite } = fixture();
		await db.insert(tedis).values({
			id: "bound-worker",
			organizationId: state === "foreign" ? "foreign" : org,
			name: "Worker",
			slug: "worker",
			retiredAt: state === "retired" ? "2026-10-19T00:00:00Z" : null,
		});
		context.tediId = "bound-worker";
		await expect(create(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM work_items").get(),
		).toEqual({ count: 0 });
	},
);

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		canonicalWorkFactoryDdl() +
			schemaDdl(organizationMembers, workEvents, tedis),
	);
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example');
		INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES('${project}','${org}','P','Project','active','{}','2026-10-19');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m','${org}','subject','member','member@example.test','member','active');`);
	const db = createDbClient(createD1Facade(sqlite));
	const context = {
		db,
		organizationId: org,
		authType: "service-binding",
		serviceBindingPrincipal: "mcp-edge",
		descopeUserId: "subject",
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Kernel": "true",
			"X-Tedix-Acting-User": "subject",
		}),
	} as BaseContext;
	return { sqlite, db, context };
}

async function create(context: BaseContext, title = "Fictional Home task") {
	return createProcedure["~orpc"].handler!({
		context,
		input: CreateWorkItemInputSchema.parse({
			title,
			projectId: project,
			workClass: "hygiene",
			purposeExceptionExpiresAt: new Date(
				Date.now() + 86_400_000,
			).toISOString(),
		}),
		path: [],
		procedure: createProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

async function bindPrimaryWorker(context: BaseContext, db: DbClient) {
	await db.insert(tedis).values({
		id: "primary",
		organizationId: org,
		name: "Worker",
		slug: "worker",
	});
	context.tediId = "primary";
}

// Home Work stays attributed to its tedi so a member's chat request is never
// recorded as that member's own human action (owner start approval counts it).
it.each(["subject", "member"])(
	"attributes Home creation to the bound tedi for a %s member claim, not to the member",
	async (subject) => {
		const { context, sqlite, db } = fixture();
		context.headers.set("X-Tedix-Acting-User", subject);
		context.descopeUserId = subject;
		await bindPrimaryWorker(context, db);
		const item = await create(context);
		expect(item).toMatchObject({
			accountableOwnerType: "tedi",
			accountableOwnerId: "primary",
		});
		expect(
			sqlite
				.prepare(
					"SELECT actor_type,actor_id FROM work_events WHERE work_item_id=? AND event_type='work.created'",
				)
				.get(item.id),
		).toEqual({ actor_type: "tedi", actor_id: "primary" });
		const member = {
			...context,
			authType: "user" as const,
			user: { sub: "subject" },
			tediId: undefined,
			headers: new Headers(),
		} as BaseContext;
		await expect(
			workItemSpecificationActor(member, item, {
				id: item.id,
				description: "Edit as if the member had created it",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	},
);

it.each(["deactivated", "foreign", "viewer"])(
	"does not create a Work under a %s member claim",
	async (state) => {
		const { context, sqlite, db } = fixture();
		await bindPrimaryWorker(context, db);
		if (state === "deactivated")
			sqlite.exec("UPDATE organization_members SET status='deactivated'");
		if (state === "foreign")
			sqlite.exec("UPDATE organization_members SET organization_id='foreign'");
		if (state === "viewer")
			sqlite.exec("UPDATE organization_members SET role='viewer'");
		await expect(create(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM work_items").get(),
		).toEqual({ count: 0 });
	},
);

it("keeps a directly authenticated member as creator despite forged acting-user headers", async () => {
	const { context, sqlite } = fixture();
	context.authType = "user";
	context.user = { sub: "subject" } as NonNullable<BaseContext["user"]>;
	context.headers.set("X-Tedix-Acting-User", "someone-else");
	const item = await create(context);
	expect(
		sqlite
			.prepare(
				"SELECT actor_id FROM work_events WHERE work_item_id=? AND event_type='work.created'",
			)
			.get(item.id),
	).toEqual({ actor_id: "member" });
});

it("rejects conflicting trusted creator claims before writing", async () => {
	const { context, sqlite } = fixture();
	context.descopeUserId = "another-subject";
	await expect(create(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(
		sqlite.prepare("SELECT count(*) AS count FROM work_items").get(),
	).toEqual({ count: 0 });
});

it("rejects receipt reminders without an existing Work target", async () => {
	const { context, db } = fixture();
	await bindPrimaryWorker(context, db);
	await expect(
		create(
			context,
			"Resolve rejected continuation receipt for 33333333-3333-4333-8333-333333333333",
		),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	const target = await create(context);
	await expect(
		create(context, `Dispatch follow-up for ${target.id}`),
	).resolves.toMatchObject({ accountableOwnerId: "primary" });
});

it.each(["apikey", "tedi", "unmarked", "public", "internal"])(
	"does not manufacture member ownership from a %s acting-user claim",
	async (principal) => {
		const { context, sqlite } = fixture();
		if (principal === "apikey") context.authType = "apikey";
		if (principal === "tedi") {
			context.authType = "tedi";
			await bindPrimaryWorker(context, context.db as DbClient);
		}
		if (principal === "internal") context.serviceBindingPrincipal = undefined;
		if (principal === "unmarked") context.headers.delete("X-Tedix-Kernel");
		if (principal === "public")
			applyInboundTrustHeaderHygiene(context.headers, false);
		const item = await create(context);
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS count FROM work_events WHERE work_item_id=? AND actor_type='user'",
				)
				.get(item.id),
		).toEqual({ count: 0 });
		const member = {
			...context,
			authType: "user" as const,
			user: { sub: "subject" },
			tediId: undefined,
			headers: new Headers(),
		} as BaseContext;
		await expect(
			workItemSpecificationActor(member, item, {
				id: item.id,
				description: "Unowned edit",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	},
);
