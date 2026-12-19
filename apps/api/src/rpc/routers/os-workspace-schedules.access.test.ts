import { DatabaseSync } from "node:sqlite";
import type { CreatePersonalResourceDelegation } from "@tedix/api-contract/schemas/personal-resource-delegations";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import * as connectionAuth from "@tedix/auth/connections";
import * as namedConnectionTokens from "@tedix/auth/named-connection-tokens";
import { connectionInstances } from "@tedix/db/schema/connection-instances";
import { apps, appTools } from "@tedix/db/schema";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { skillRuns, skillSchedules } from "@tedix/db/schema/cognitive";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceAccessEdges,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import {
	type NewOsWorkspaceResourceRow,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { osOutputs } from "@tedix/db/tenant-store/outputs-schema";
import { personalResourceDelegations } from "@tedix/db/schema/personal-resource-delegations";
import { tedis } from "@tedix/db/schema/tedis";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { confirmWorkspaceFileResource } from "../../services/workspace-resource-storage";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	skills: new Map<string, unknown>(),
	runtime: vi.fn(),
	validate: vi.fn(),
	realConsent: false,
}));

vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntry: async (_db: unknown, id: string) => mocks.skills.get(id),
}));
vi.mock("../../services/skill-runtime-client", () => ({
	callSkillRuntime: mocks.runtime,
}));
vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: () => ({}),
}));
vi.mock("../../services/personal-resource-delegation-consent", () => ({
	preparePersonalResourceDelegation: async (
		context: BaseContext,
		input: CreatePersonalResourceDelegation,
	) => {
		if (mocks.realConsent) {
			const actual = await vi.importActual<
				typeof import("../../services/personal-resource-delegation-consent")
			>("../../services/personal-resource-delegation-consent");
			return actual.preparePersonalResourceDelegation(context, input);
		}
		return {
			...input,
			id: crypto.randomUUID(),
			organizationId: "org-1",
			ownerUserId: context.user?.sub,
			providerId: "google-gmail",
			resourceType: "mailbox",
			providerResourceId: "robin@example.test",
			accountSubject: "google-robin",
			grantFingerprint: "fingerprint",
			requiredScopes: [],
			createdAt: new Date().toISOString(),
			revokedAt: null,
		};
	},
}));
vi.mock("../../services/personal-resource-delegation-run", () => ({
	validatePersonalRunSources: mocks.validate,
}));
const { osWorkspacesContractRouter } = await import("./os-workspaces");

const OWNER = "member-robin";
const OTHER = "member-kai";
const TEDI = "10000000-0000-4000-8000-0000000000aa";
const FACTORY = "inbox-factory-skill";
const ACTIONS = "inbox-actions-skill";
const ACCOUNT = "10000000-0000-4000-8000-0000000000c1";

function createEnv(): CloudflareEnv {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			tedis,
			connectionInstances,
			osWorkspaces,
			osOutputs,
			osWorkspaceResources,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			personalResourceDelegations,
			apps,
			appTools,
			userConfigs,
			auditEvents,
			organizationMembers,
			skillRuns,
			skillSchedules,
		),
	);
	sqlite.exec(`
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
		INSERT INTO organizations (id, name) VALUES ('org-1', 'Fictional Org'), ('org-2', 'Other Org');
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','member','active'),
		       ('m-kai','org-1','member-kai','kai@example.test','member','active'),
		       ('m-robin-2','org-2','member-robin','robin@example.test','member','active');
	`);
	workspaceOutputFixture(sqlite);
	return {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		DB: createD1Facade(sqlite),
	} as CloudflareEnv;
}

function member(
	env: CloudflareEnv,
	sub: string,
	{ organizationId = "org-1", permissions = ["os:read", "os:author"] } = {},
) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: {
			authType: "user",
			db: createDbClient(env.DB) as BaseContext["db"],
			env,
			headers: new Headers(),
			organizationId,
			url: new URL("https://api.tedix.test/rpc/os-workspaces"),
			user: {
				aud: "test",
				dct: "tenant-1",
				exp: 2,
				iat: 1,
				iss: "https://auth.tedix.test",
				permissions,
				roles: [],
				sub,
			},
		} as BaseContext,
	});
}

function skill(id: string, gmailTools: string[]) {
	return {
		id,
		slug: id,
		tediId: TEDI,
		revision: 3,
		lifecycleState: "active",
		content: `---\nname: ${id}\ncapabilities:\n  mcp:\n    tedix: [get_os_output]\n    google_gmail: [${gmailTools.join(", ")}]\n---\n# ${id}\n`,
		files: { "scripts/workflow.ts": "export default { async run() {} };" },
	};
}

const GMAIL_TOOLS = [
	"search_threads",
	"label_thread",
	"trash_thread",
	"send_message",
];

async function setupWorkspace() {
	const env = createEnv();
	const db = createDbClient(env.DB);
	await db.insert(apps).values([
		{
			id: "app-mail",
			organizationId: "org-1",
			name: "Google Gmail",
			slug: "google-gmail",
		},
	] as never);
	for (const [index, toolId] of GMAIL_TOOLS.entries())
		await db.insert(appTools).values({
			id: `t${index}`,
			appId: "app-mail",
			toolId,
			toolTypeId: "mcp",
			title: toolId,
			description: toolId,
			inputSchema: {},
			config: {
				transport: "mcp",
				mcpToolName: toolId,
				auth: {
					type: "connection",
					connectionId: "google-gmail",
					credentialScope: "user",
					scopes: [],
				},
			},
		} as never);
	mocks.skills.set(FACTORY, skill(FACTORY, ["search_threads"]));
	mocks.skills.set(ACTIONS, skill(ACTIONS, GMAIL_TOOLS));
	const owner = member(env, OWNER);
	const { workspace } = await owner.workspaces.create({
		name: "Robin's inbox",
		visibility: "private",
	});
	const now = new Date().toISOString();
	const row = (
		id: string,
		values: Pick<
			NewOsWorkspaceResourceRow,
			"providerId" | "resourceType" | "providerResourceId" | "name"
		> &
			Partial<NewOsWorkspaceResourceRow>,
	): NewOsWorkspaceResourceRow => ({
		id,
		organizationId: "org-1",
		workspaceId: workspace.id,
		slot: null,
		connectionScope: "tenant",
		personalOwnerUserId: null,
		connectionInstanceId: null,
		providerAccess: null,
		requiredScopes: "[]",
		metadata: "{}",
		status: "active",
		createdByKind: "user",
		createdById: OWNER,
		createdAt: now,
		updatedAt: now,
		removedAt: null,
		...values,
	});
	const factoryLink = crypto.randomUUID();
	const mailbox = crypto.randomUUID();
	for (const resource of [
		row(factoryLink, {
			providerId: "tedix",
			resourceType: "skill",
			providerResourceId: FACTORY,
			name: "Inbox factory",
		}),
		row(crypto.randomUUID(), {
			providerId: "tedix",
			resourceType: "skill",
			providerResourceId: ACTIONS,
			name: "Inbox actions",
		}),
		row(mailbox, {
			providerId: "google-gmail",
			connectionScope: "user",
			personalOwnerUserId: OWNER,
			connectionInstanceId: ACCOUNT,
			resourceType: "mailbox",
			providerResourceId: "robin@example.test",
			name: "Gmail: robin@example.test",
		}),
	])
		await confirmWorkspaceFileResource(db, resource);
	const workspaceId = workspace.id;
	const access = { workspaceId, resourceId: mailbox };
	return {
		env,
		db,
		workspaceId,
		access,
		readConsent: {
			workspaceId,
			resourceId: factoryLink,
			providerId: "google-gmail",
		},
		owner,
		setAccess: (level: "none" | "read" | "organise") =>
			owner.schedules.setPersonalAccess({ ...access, level }),
	};
}

beforeEach(() => {
	vi.restoreAllMocks();
	mocks.realConsent = false;
	mocks.skills.clear();
	mocks.runtime.mockReset();
	mocks.runtime.mockResolvedValue({ runId: "run-1" });
	mocks.validate.mockReset();
	mocks.validate.mockImplementation(
		async (_context: unknown, input: { resourceAccessEnvelope: unknown }) =>
			input.resourceAccessEnvelope,
	);
});

describe("background read consent with a default personal login", () => {
	const token = {
		id: "default-grant",
		tokenSub: "google-robin",
		accessToken: "fixture-token",
		scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
	};
	async function setup() {
		mocks.realConsent = true;
		const { db, readConsent, owner } = await setupWorkspace();
		await db.insert(tedis).values({
			id: TEDI,
			organizationId: "org-1",
			name: "Inbox helper",
			slug: "inbox-helper",
		});
		const fetchDefault = vi
			.spyOn(connectionAuth, "fetchConnectionToken")
			.mockResolvedValue(token);
		const fetchNamed = vi
			.spyOn(namedConnectionTokens, "fetchPersonalConnectionToken")
			.mockResolvedValue(null);
		return { db, request: readConsent, fetchDefault, fetchNamed, owner };
	}

	it("pins the default login and persists read-only consent without Add account or OAuth", async () => {
		const { owner, db, request } = await setup();
		await expect(
			owner.schedules.allowPersonalRead(request),
		).resolves.toMatchObject({ status: "allowed" });
		const [account] = await db.select().from(connectionInstances);
		expect(account).toMatchObject({
			ownerUserId: OWNER,
			organizationId: null,
			providerId: "google-gmail",
			tokenIds: [token.id],
			tokenSub: token.tokenSub,
		});
		const [grant] = await db.select().from(personalResourceDelegations);
		expect(grant).toMatchObject({
			ownerUserId: OWNER,
			connectionInstanceId: account!.id,
			accountSubject: token.tokenSub,
			operations: ["read"],
			toolIds: ["search_threads"],
		});
		await owner.schedules.allowPersonalRead(request);
		expect(await db.select().from(connectionInstances)).toHaveLength(1);
	});

	it.each([null, { ...token, tokenSub: undefined }])(
		"does not grant access for an absent or unverified default login: %j",
		async (missing) => {
			const { owner, db, request, fetchDefault } = await setup();
			fetchDefault.mockResolvedValue(missing);
			await expect(owner.schedules.allowPersonalRead(request)).resolves.toEqual(
				{
					status: "not_connected",
					providerId: "google-gmail",
				},
			);
			expect(await db.select().from(connectionInstances)).toHaveLength(0);
			expect(await db.select().from(personalResourceDelegations)).toHaveLength(
				0,
			);
		},
	);

	it("does not hide vault errors as a disconnected account", async () => {
		const { owner, request, fetchDefault } = await setup();
		fetchDefault.mockRejectedValue(new Error("vault unavailable"));
		await expect(owner.schedules.allowPersonalRead(request)).rejects.toThrow(
			"vault unavailable",
		);
	});

	it("refuses a default grant that changes during consent", async () => {
		const { owner, db, request, fetchDefault } = await setup();
		fetchDefault
			.mockResolvedValueOnce(token)
			.mockResolvedValue({ ...token, id: "reconnected-grant" });
		await expect(
			owner.schedules.allowPersonalRead(request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await db.select().from(personalResourceDelegations)).toHaveLength(0);
	});

	it("refuses a default login missing the required read scope", async () => {
		const { owner, db, request, fetchDefault } = await setup();
		fetchDefault.mockResolvedValue({ ...token, scopes: [] });
		await expect(
			owner.schedules.allowPersonalRead(request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await db.select().from(personalResourceDelegations)).toHaveLength(0);
	});

	it("keeps an existing named account instead of adopting the default", async () => {
		const { owner, db, request, fetchDefault, fetchNamed } = await setup();
		await db.insert(connectionInstances).values({
			id: ACCOUNT,
			ownerUserId: OWNER,
			providerId: "google-gmail",
			label: "robin@example.test",
			tokenIds: ["named-grant"],
			tokenSub: "named-robin",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		});
		fetchNamed.mockResolvedValue({
			...token,
			id: "named-grant",
			tokenSub: "named-robin",
		});
		await expect(
			owner.schedules.allowPersonalRead(request),
		).resolves.toMatchObject({ status: "allowed" });
		expect(fetchDefault).not.toHaveBeenCalled();
		expect(await db.select().from(connectionInstances)).toHaveLength(1);
		const [grant] = await db.select().from(personalResourceDelegations);
		expect(grant!.connectionInstanceId).toBe(ACCOUNT);
	});
});

const runRequest = (workspaceId: string, skillId = ACTIONS) => ({
	workspaceId,
	skillId,
	idempotencyKey: crypto.randomUUID(),
});

describe("schedule permissions", () => {
	it.each([
		{ caller: "an unshared member", sub: OTHER, code: "NOT_FOUND" },
		{
			caller: "the owner in another organization",
			sub: OWNER,
			organizationId: "org-2",
			code: "NOT_FOUND",
		},
		{
			caller: "the owner without author permission",
			sub: OWNER,
			permissions: ["os:read"],
			code: "FORBIDDEN",
		},
	])(
		"refuses schedule actions by $caller",
		async ({ sub, organizationId, permissions, code }) => {
			const { env, workspaceId, access, readConsent } = await setupWorkspace();
			const { schedules } = member(env, sub, { organizationId, permissions });
			if (code === "NOT_FOUND") {
				await expect(schedules.list({ workspaceId })).rejects.toMatchObject({
					code,
				});
			}
			await expect(
				schedules.runNow(runRequest(workspaceId)),
			).rejects.toMatchObject({ code });
			await expect(
				schedules.setPersonalAccess({ ...access, level: "organise" }),
			).rejects.toMatchObject({ code });
			await expect(
				schedules.allowPersonalRead(readConsent),
			).rejects.toMatchObject({ code });
			expect(mocks.runtime).not.toHaveBeenCalled();
		},
	);

	it("lets a build collaborator see schedules without accessing the owner's account", async () => {
		const { env, db, workspaceId, access, readConsent, setAccess } =
			await setupWorkspace();
		await setAccess("organise");
		await db.insert(osWorkspaceAccessEdges).values({
			id: "build-access",
			organizationId: "org-1",
			workspaceId,
			targetUserId: OTHER,
			kind: "user",
			edgeKey: `user:${OWNER}`,
			sharerUserId: OWNER,
			role: "build",
		});
		const { schedules } = member(env, OTHER);
		const { items } = await schedules.list({ workspaceId });
		expect(
			items.find((item) => item.skillId === ACTIONS)?.personalRead,
		).toMatchObject({ level: "none", grantId: null, canAllow: false });
		await expect(
			schedules.setPersonalAccess({ ...access, level: "none" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			schedules.allowPersonalRead(readConsent),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			schedules.runNow({ ...runRequest(workspaceId), needs: "organise" }),
		).resolves.toMatchObject({ status: "needs_access", resourceId: null });
		expect(mocks.runtime).not.toHaveBeenCalled();
	});
});

describe("run a linked skill now", () => {
	it("requires organise access at dispatch and stops running after revocation", async () => {
		const { workspaceId, access, owner, setAccess } = await setupWorkspace();
		const params = { cardSheetId: "sheet-1", row: 2, kind: "archive" };
		const run = () =>
			owner.schedules.runNow({
				...runRequest(workspaceId),
				params,
				needs: "organise",
			});
		const read = await setAccess("read");
		const grant = read.skills.find((entry) => entry.skillId === ACTIONS);
		expect(grant).toMatchObject({
			grantId: expect.any(String),
			toolIds: ["search_threads"],
		});
		expect(
			(await setAccess("read")).skills.find(
				(entry) => entry.skillId === ACTIONS,
			)?.grantId,
		).toBe(grant?.grantId);
		const denied = {
			status: "needs_access",
			providerName: "Gmail",
			resourceId: access.resourceId,
		};
		await expect(run()).resolves.toMatchObject({ ...denied, level: "read" });
		expect(mocks.runtime).not.toHaveBeenCalled();
		expect(mocks.validate).not.toHaveBeenCalled();

		await setAccess("organise");
		const listed = await owner.schedules.list({ workspaceId });
		expect(
			listed.items.find((item) => item.skillId === FACTORY)?.personalRead
				?.level,
		).toBe("read");
		await expect(run()).resolves.toEqual({ status: "started", runId: "run-1" });
		expect(mocks.runtime.mock.calls[0]?.[2]).toMatchObject({
			createdBy: `user:${OWNER}`,
			skillId: ACTIONS,
			params: { ...params, workspaceId },
			resourceAccessEnvelope: {
				sources: [
					{
						personalOwnerUserId: OWNER,
						workspaceResourceId: access.resourceId,
						operations: ["modify", "read"],
						toolIds: ["label_thread", "search_threads"],
					},
				],
			},
		});

		await setAccess("none");
		await expect(run()).resolves.toMatchObject({ ...denied, level: "none" });
		expect(
			(await owner.schedules.list({ workspaceId })).items.map(
				(item) => item.personalRead?.level,
			),
		).toEqual(["none", "none"]);
		expect(mocks.runtime).toHaveBeenCalledTimes(1);
		expect(mocks.validate).toHaveBeenCalledTimes(1);
	});

	it("runs a scheduled skill early with exactly its schedule's params", async () => {
		const { db, workspaceId, owner } = await setupWorkspace();
		await db.insert(skillSchedules).values({
			id: "schedule-1",
			organizationId: "org-1",
			skillId: FACTORY,
			tediId: TEDI,
			cron: "0 8 * * *",
			params: { mode: "research" },
			nextFireAt: "2026-11-25T08:00:00.000Z",
		});
		await owner.schedules.runNow(runRequest(workspaceId, FACTORY));
		// A strict skill rejects any key it does not know, so nothing is added.
		expect(mocks.runtime.mock.calls[0]?.[2].params).toEqual({
			mode: "research",
		});
	});

	it("starts a skill linked beyond the first resource page without personal access", async () => {
		const { db, workspaceId, owner } = await setupWorkspace();
		const now = new Date().toISOString();
		// These files and the seeded Gmail mailbox sort before "Inbox actions".
		for (let i = 0; i < 199; i++) {
			await db.insert(osWorkspaceResources).values({
				id: crypto.randomUUID(),
				organizationId: "org-1",
				workspaceId,
				providerId: "tedix",
				connectionScope: "tenant",
				resourceType: "file",
				providerResourceId: `file-${i}`,
				name: `File ${i}`,
				createdByKind: "user",
				createdById: OWNER,
				createdAt: now,
				updatedAt: now,
			});
		}

		await expect(
			owner.schedules.runNow(runRequest(workspaceId)),
		).resolves.toEqual({ status: "started", runId: "run-1" });
		expect(
			mocks.runtime.mock.calls[0]?.[2].resourceAccessEnvelope,
		).toBeUndefined();
	});

	it("refuses a skill that exists but is not linked", async () => {
		const { workspaceId, owner } = await setupWorkspace();
		mocks.skills.set("elsewhere", skill("elsewhere", []));
		await expect(
			owner.schedules.runNow(runRequest(workspaceId, "elsewhere")),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.runtime).not.toHaveBeenCalled();
	});
});
