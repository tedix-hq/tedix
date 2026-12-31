import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { call } from "@orpc/server";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import type { BaseContext } from "../../orpc";
import { createProcedure } from "./work-item-create";

const { session, queryFailure } = vi.hoisted(() => ({
	session: vi.fn(),
	queryFailure: vi.fn(),
}));
vi.mock("@tedix/db/utils/query-failure", async (original) => {
	const actual =
		await original<typeof import("@tedix/db/utils/query-failure")>();
	return {
		...actual,
		logQueryFailure: (...args: Parameters<typeof actual.logQueryFailure>) => {
			queryFailure(...args);
			actual.logQueryFailure(...args);
		},
	};
});
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credentials",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/external-agent-identity/mcp-credentials")
		>()),
		resolveAuthorizedExternalAgentMcpSession: session,
	}),
);
const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
const personOwner = {
	accountableOwnerType: "user",
	accountableOwnerId: "person",
};
const tediOwner = { accountableOwnerType: "tedi", accountableOwnerId: "cto" };

afterEach(() => {
	session.mockReset();
	queryFailure.mockReset();
});

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, org, "other");
	await engine.exec(`INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES('${project}','${org}','P','Project','active','{}','2026-11-17');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES('m','${org}','person','person@example.test','member','active');
		${signInIdentities({ person: "subject" })}
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('cto','${org}','CTO','cto','active');`);
	const person = {
		db,
		organizationId: org,
		authType: "user",
		user: { sub: "subject" },
		headers: new Headers(),
	} as BaseContext;
	return { engine, person };
}

async function principal(
	engine: Awaited<ReturnType<typeof migratedCoreFixture>>["engine"],
	binding: string,
	bindingId: string,
	metadata: Record<string, unknown> = {},
) {
	await engine.query(
		`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at)
			VALUES('agent',$1,'local-agent','Local agent',$2,$3,'user','person',$4,'2026-11-17T00:00:00Z','2026-11-17T00:00:00Z')`,
		[org, binding, bindingId, JSON.stringify(metadata)],
	);
}

/** An external agent as the MCP gateway forwards it. */
function agent(person: BaseContext): BaseContext {
	session.mockResolvedValue({
		session: {
			externalSessionKey: "claude-code:example",
			harness: "claude-code",
			creditEligible: false,
		},
	});
	return {
		...person,
		authType: "service-binding",
		serviceBindingPrincipal: "mcp-edge",
		user: undefined,
		externalAgentPrincipalId: "agent",
		externalAgentSessionId: "session",
		externalAgentClientRecordId: "client",
	} as BaseContext;
}

function create(context: BaseContext, input: Record<string, unknown> = {}) {
	return createProcedure["~orpc"].handler!({
		context,
		input: CreateWorkItemInputSchema.parse({
			title: "Fictional task",
			projectId: project,
			workClass: "hygiene",
			purposeExceptionExpiresAt: new Date(
				Date.now() + 86_400_000,
			).toISOString(),
			...input,
		}),
		path: [],
		procedure: createProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

it("defaults to the person creating Work unless they name another owner", async () => {
	const { person } = await fixture();
	expect(await create(person)).toMatchObject(personOwner);
	expect(await create(person, tediOwner)).toMatchObject(tediOwner);
});

it("names nobody for Work a tedi proposes through Home", async () => {
	const { person } = await fixture();
	const home = {
		...person,
		authType: "service-binding",
		serviceBindingPrincipal: "mcp-edge",
		user: undefined,
		descopeUserId: "subject",
		headers: new Headers({
			"X-Tedix-Kernel": "true",
			"X-Tedix-Acting-User": "subject",
		}),
	} as BaseContext;
	expect(await create(home)).toMatchObject({
		accountableOwnerType: null,
		accountableOwnerId: null,
	});
});

it("names the person who registered a local external agent", async () => {
	const { person, engine } = await fixture();
	await principal(engine, "aih_m2m", "client-id");
	expect(await create(agent(person))).toMatchObject(personOwner);
});

it("names the person an API-key agent represents", async () => {
	const { person, engine } = await fixture();
	await principal(engine, "api_key", "key-id", { representedUserId: "person" });
	expect(await create(agent(person))).toMatchObject(personOwner);
});

it("names the owner of an owner-host agent session", async () => {
	const { person, engine } = await fixture();
	await engine.exec("UPDATE organization_members SET role='owner'");
	await principal(engine, "owner_user", "person");
	await engine.exec(`INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,credit_eligible,started_at,last_seen_at)
		VALUES('host-session','${org}','agent','codex:example:owner-host','codex','1','openai','example','1','explicit',false,'2026-11-17T00:00:00Z','2026-11-17T00:00:00Z')`);
	expect(
		await create({
			...person,
			user: { sub: "subject", scopes: ["mcp:work.admin"] },
			ownerHostSessionId: "host-session",
		} as BaseContext),
	).toMatchObject(personOwner);
});

it.each([
	[
		"an agent whose person left",
		"UPDATE organization_members SET status='suspended'",
	],
	[
		"an agent registered in another organization",
		"UPDATE external_agent_principals SET organization_id='other'",
	],
])("refuses ownerless Work from %s", async (_name, sql) => {
	const { person, engine } = await fixture();
	await principal(engine, "aih_m2m", "client-id");
	await engine.exec(sql);
	await expect(create(agent(person))).rejects.toThrow(
		"requires an accountable owner",
	);
});

it("requires a workload agent to name an owner", async () => {
	const { person, engine } = await fixture();
	await principal(engine, "github_actions_oidc", "repo:example/repo");
	const workload = agent(person);
	await expect(create(workload)).rejects.toThrow(
		"requires an accountable owner",
	);
	expect(await create(workload, personOwner)).toMatchObject(personOwner);
});

it("refuses half an owner pair", async () => {
	const { person } = await fixture();
	await expect(
		create(person, { accountableOwnerType: "user" }),
	).rejects.toThrow("must be provided together");
});

it("refuses a deactivated member as accountable owner", async () => {
	const { person, engine } = await fixture();
	await engine.exec(
		`INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES('m2','${org}','gone','gone@example.test','member','deactivated');
		${signInIdentities({ gone: "gone-sub" })}`,
	);
	await expect(
		create(person, {
			accountableOwnerType: "user",
			accountableOwnerId: "gone",
		}),
	).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
});

it("refuses an active tedi from another organization as accountable owner", async () => {
	const { person, engine } = await fixture();
	await engine.exec(
		"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('other-cto','other','Other CTO','other-cto','active')",
	);
	await expect(
		create(person, { ...tediOwner, accountableOwnerId: "other-cto" }),
	).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
});

it("hands back the Work a tedi chat already opened when its message is retried", async () => {
	const { person } = await fixture();
	const open = (source: string) =>
		create(person, {
			sourceSessionKey: "agent:main:c1",
			sourceIntentId: "agent:main:c1:open_work_item:abc",
			provenance: { source },
		});
	const first = await open("tedi.open_work_item");
	const retry = await open("tedi.open_work_item");
	expect(retry.id).toBe(first.id);
	// Any other producer that reuses a key is still refused, as an expected
	// conflict rather than a logged database failure.
	await expect(open("someone.else")).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(queryFailure).not.toHaveBeenCalled();
});

it("makes one task per key, also when the same send arrives twice at once", async () => {
	const { engine, person } = await fixture();
	const send = (idempotencyKey: string) =>
		call(
			createProcedure,
			CreateWorkItemInputSchema.parse({
				title: "Order the parts",
				projectId: project,
				idempotencyKey,
			}),
			{ context: { ...person, env: {} as CloudflareEnv } },
		);
	const [first, second] = await Promise.all([send("one"), send("one")]);
	expect(second.id).toBe(first.id);
	expect((await send("one")).id).toBe(first.id);
	expect((await send("two")).id).not.toBe(first.id);
	const { rows } = await engine.query<{ tasks: number; events: number }>(
		`SELECT (SELECT count(*)::int FROM work_items) AS tasks,
			(SELECT count(*)::int FROM work_events WHERE event_type='work.created') AS events`,
	);
	expect(rows[0]).toEqual({ tasks: 2, events: 2 });
});
