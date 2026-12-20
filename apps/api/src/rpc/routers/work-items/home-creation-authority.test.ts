import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { type DbClient } from "@tedix/db/client";
import { tedis } from "@tedix/db/schema/tedis";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import type { BaseContext } from "../../orpc";
import { expect, it } from "vite-plus/test";
import { createProcedure } from "./work-item-create";
import { workItemSpecificationActor } from "./specification-policy";
import { applyInboundTrustHeaderHygiene } from "@tedix/worker-kit/request-auth";

const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";

it.each(["foreign", "retired"])(
	"rejects a %s bound worker before granting member creation authority",
	async (state) => {
		const { context, db, core } = await fixture();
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
			(await core.engine.query("SELECT count(*) AS count FROM work_items"))
				.rows[0],
		).toEqual({ count: 0 });
	},
);

async function fixture() {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "foreign");
	await core.engine
		.exec(`INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example');
		INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES('${project}','${org}','P','Project','active','{}','2026-10-19');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m','${org}','subject','member','member@example.test','member','active');`);
	const db = core.db;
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
	return { core, db, context };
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
		const { context, core, db } = await fixture();
		context.headers.set("X-Tedix-Acting-User", subject);
		context.descopeUserId = subject;
		await bindPrimaryWorker(context, db);
		const item = await create(context);
		expect(item).toMatchObject({
			accountableOwnerType: "tedi",
			accountableOwnerId: "primary",
		});
		expect(
			(
				await core.engine.query(
					"SELECT actor_type,actor_id FROM work_events WHERE work_item_id=$1 AND event_type='work.created'",
					[item.id],
				)
			).rows[0],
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
		const { context, core, db } = await fixture();
		await bindPrimaryWorker(context, db);
		if (state === "deactivated")
			await core.engine.exec(
				"UPDATE organization_members SET status='deactivated'",
			);
		if (state === "foreign")
			await core.engine.exec(
				"UPDATE organization_members SET organization_id='foreign'",
			);
		if (state === "viewer")
			await core.engine.exec("UPDATE organization_members SET role='viewer'");
		await expect(create(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(await core.engine.query("SELECT count(*) AS count FROM work_items"))
				.rows[0],
		).toEqual({ count: 0 });
	},
);

it("keeps a directly authenticated member as creator despite forged acting-user headers", async () => {
	const { context, core } = await fixture();
	context.authType = "user";
	context.user = { sub: "subject" } as NonNullable<BaseContext["user"]>;
	context.headers.set("X-Tedix-Acting-User", "someone-else");
	const item = await create(context);
	expect(
		(
			await core.engine.query(
				"SELECT actor_id FROM work_events WHERE work_item_id=$1 AND event_type='work.created'",
				[item.id],
			)
		).rows[0],
	).toEqual({ actor_id: "member" });
});

it("rejects conflicting trusted creator claims before writing", async () => {
	const { context, core } = await fixture();
	context.descopeUserId = "another-subject";
	await expect(create(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(
		(await core.engine.query("SELECT count(*) AS count FROM work_items"))
			.rows[0],
	).toEqual({ count: 0 });
});

it("rejects receipt reminders without an existing Work target", async () => {
	const { context, db } = await fixture();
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
		const { context, core } = await fixture();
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
			(
				await core.engine.query(
					"SELECT count(*) AS count FROM work_events WHERE work_item_id=$1 AND actor_type='user'",
					[item.id],
				)
			).rows[0],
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
