import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
/**
 * Work created without a named owner must still be acceptable: acceptance
 * refuses Work that nobody answers for, and `tedix work create` names nobody
 * unless `--owner` is passed.
 */
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { createProcedure } from "./work-item-create";

const { session, insertFailure, queryFailure } = vi.hoisted(() => ({
	session: vi.fn(),
	insertFailure: { error: undefined as Error | undefined },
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
vi.mock("@tedix/db/queries/work-items/work-item-create", async (original) => {
	const actual =
		await original<
			typeof import("@tedix/db/queries/work-items/work-item-create")
		>();
	return {
		...actual,
		createWorkItem: (...args: Parameters<typeof actual.createWorkItem>) => {
			if (insertFailure.error) throw insertFailure.error;
			return actual.createWorkItem(...args);
		},
	};
});

const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
afterEach(() => {
	session.mockReset();
	queryFailure.mockReset();
	insertFailure.error = undefined;
});

async function fixture() {
	const sqlite = await migratedCoreFixture();
	await seedCoreOrganizations(sqlite.db, "other");
	await sqlite.engine
		.exec(`INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example');
		INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES('${project}','${org}','P','Project','active','{}','2026-11-17');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m','${org}','subject','person','person@example.test','member','active');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('cto','${org}','CTO','cto','active');`);
	const db = sqlite.db;
	const person = {
		db,
		organizationId: org,
		authType: "user",
		user: { sub: "subject" },
		headers: new Headers(),
	} as BaseContext;
	return { sqlite, db, person };
}

async function principal(
	sqlite: Awaited<ReturnType<typeof migratedCoreFixture>>,
	binding: string,
	bindingId: string,
	metadata: Record<string, unknown> = {},
) {
	await sqlite.engine.query(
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

async function create(
	context: BaseContext,
	input: Record<string, unknown> = {},
) {
	const item = await createProcedure["~orpc"].handler!({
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
	return { type: item.accountableOwnerType, id: item.accountableOwnerId };
}

it("makes the person who creates Work its accountable owner", async () => {
	const { person } = await fixture();
	expect(await create(person)).toEqual({ type: "user", id: "person" });
});

it("keeps an owner the caller named", async () => {
	const { person } = await fixture();
	expect(
		await create(person, {
			accountableOwnerType: "tedi",
			accountableOwnerId: "cto",
		}),
	).toMatchObject({ type: "tedi", id: "cto" });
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
	expect(await create(home)).toMatchObject({ type: null, id: null });
});

it("names the person who registered a local external agent", async () => {
	const { person, sqlite } = await fixture();
	await principal(sqlite, "aih_m2m", "client-id");
	expect(await create(agent(person))).toEqual({ type: "user", id: "person" });
});

it("names the person an API-key agent represents", async () => {
	const { person, sqlite } = await fixture();
	await principal(sqlite, "api_key", "key-id", { representedUserId: "person" });
	expect(await create(agent(person))).toMatchObject({
		type: "user",
		id: "person",
	});
});

it("names the owner of an owner-host agent session", async () => {
	const { person, sqlite } = await fixture();
	await sqlite.engine.exec("UPDATE organization_members SET role='owner'");
	await principal(sqlite, "owner_user", "person");
	await sqlite.engine
		.exec(`INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,credit_eligible,started_at,last_seen_at)
		VALUES('host-session','${org}','agent','codex:example:owner-host','codex','1','openai','example','1','explicit',false,'2026-11-17T00:00:00Z','2026-11-17T00:00:00Z')`);
	expect(
		await create({
			...person,
			user: { sub: "subject", scopes: ["mcp:work.admin"] },
			ownerHostSessionId: "host-session",
		} as BaseContext),
	).toMatchObject({ type: "user", id: "person" });
});

it.each([
	["a workload agent", "github_actions_oidc", "repo:example/repo", ""],
	[
		"an agent whose person left",
		"aih_m2m",
		"client-id",
		"UPDATE organization_members SET status='suspended'",
	],
	[
		"an agent registered in another organization",
		"aih_m2m",
		"client-id",
		"UPDATE external_agent_principals SET organization_id='other'",
	],
])(
	"refuses routine Work from %s with one actionable owner requirement",
	async (_name, binding, bindingId, sql) => {
		const { person, sqlite } = await fixture();
		await principal(sqlite, binding, bindingId);
		if (sql) await sqlite.engine.exec(sql);
		await expect(create(agent(person))).rejects.toThrow(
			"requires an accountable owner",
		);
	},
);

it("lets the same agent session create Work when it names an owner", async () => {
	const { person, sqlite } = await fixture();
	await principal(sqlite, "github_actions_oidc", "repo:example/repo");
	expect(
		await create(agent(person), {
			accountableOwnerType: "user",
			accountableOwnerId: "person",
		}),
	).toEqual({ type: "user", id: "person" });
});

it("refuses half an owner pair", async () => {
	const { person } = await fixture();
	await expect(
		create(person, { accountableOwnerType: "user" }),
	).rejects.toThrow("must be provided together");
});

it.each([
	["an unknown user", "user", "U39z24M4", ""],
	[
		"a deactivated member",
		"user",
		"gone",
		`INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m2','${org}','gone-sub','gone','gone@example.test','member','deactivated');`,
	],
	["an unknown tedi", "tedi", "missing-tedi", ""],
])("refuses %s as accountable owner", async (_name, type, id, sql) => {
	const { person, sqlite } = await fixture();
	if (sql) await sqlite.engine.exec(sql);
	await expect(
		create(person, { accountableOwnerType: type, accountableOwnerId: id }),
	).rejects.toThrow("is not active in organization");
});

it("hands back the Work a tedi chat already opened when its message is retried", async () => {
	const { person } = await fixture();
	const open = (source: string, key = "agent:main:c1:open_work_item:abc") =>
		createProcedure["~orpc"].handler!({
			context: person,
			input: CreateWorkItemInputSchema.parse({
				title: "Ship it",
				projectId: project,
				workClass: "hygiene",
				purposeExceptionExpiresAt: new Date(
					Date.now() + 86_400_000,
				).toISOString(),
				sourceSessionKey: "agent:main:c1",
				sourceIntentId: key,
				provenance: { source },
			}),
			path: [],
			procedure: createProcedure,
			signal: undefined,
			lastEventId: undefined,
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

it("refuses a reused sourceIntentId with CONFLICT when Postgres reports it", async () => {
	const { person } = await fixture();
	const pg = Object.assign(
		new Error(
			'duplicate key value violates unique constraint "uniq_work_items_org_source_intent"',
		),
		{ code: "23505", constraint: "uniq_work_items_org_source_intent" },
	);
	insertFailure.error = new Error("Failed query: insert into work_items", {
		cause: pg,
	});
	await expect(
		create(person, { sourceIntentId: "intake:x:1" }),
	).rejects.toMatchObject({
		code: "CONFLICT",
		message:
			"A Work Item with this sourceIntentId already exists in this organization",
	});
});
