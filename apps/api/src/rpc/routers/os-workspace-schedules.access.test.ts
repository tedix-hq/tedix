import type { CreatePersonalResourceDelegation } from "@tedix/api-contract/schemas/personal-resource-delegations";
import { createRouterClient } from "@orpc/server";
import { NOMINAL_TURN_CREDITS } from "@tedix/api-contract/schemas/billing-credits";
import { apps } from "@tedix/db/schema-pg/tables/access";
import { appTools } from "@tedix/db/schema-pg/tables/apps";
import { connectionInstances } from "@tedix/db/schema-pg/tables/connections";
import { personalResourceDelegations } from "@tedix/db/schema-pg/tables/sign-ins";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
} from "@tedix/db/schema-pg/tables/skills";
import { tediCallCosts, tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	osWorkspaceAccessEdges,
	osWorkspaceResources,
} from "@tedix/db/schema-pg/tables/workspaces";
import { eq, isNull } from "drizzle-orm";
import * as connectionAuth from "@tedix/auth/connections";
import * as namedConnectionTokens from "@tedix/auth/named-connection-tokens";
import { type NewOsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { setPersonalConnectionConsumerGrants } from "@tedix/db/queries/personal-connection-grants";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import { confirmWorkspaceFileResource } from "../../services/workspace-resource-storage";
import { personalConnectionGrantFingerprint } from "../../services/personal-resource-delegation-authority";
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
			grantFingerprint: await personalConnectionGrantFingerprint(["grant-1"]),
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

async function createEnv() {
	const { db, engine, url } = await createWorkspaceTestCore("org-1", "org-2");
	await engine.exec(`
		INSERT INTO users (id, email)
		VALUES ('member-robin','robin@example.test'), ('member-kai','kai@example.test');
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','member','active'),
		       ('m-kai','org-1','member-kai','kai@example.test','member','active'),
		       ('m-robin-2','org-2','member-robin','robin@example.test','member','active');
	`);
	workspaceOutputFixture(db);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	return { db, env };
}

function member(
	{ db, env }: Awaited<ReturnType<typeof createEnv>>,
	sub: string,
	{ organizationId = "org-1", permissions = ["os:read", "os:author"] } = {},
) {
	return createRouterClient(osWorkspacesContractRouter, {
		path: ["osWorkspaces"],
		interceptors: [workspaceTestRequest],
		context: {
			authType: "user",
			db,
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

async function setupWorkspace({ attached = true } = {}) {
	const fixture = await createEnv();
	const { db } = fixture;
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
	const owner = member(fixture, OWNER);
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
	if (attached)
		await db.insert(connectionInstances).values({
			id: ACCOUNT,
			ownerUserId: OWNER,
			providerId: "google-gmail",
			label: "Work",
			tokenIds: ["grant-1"],
			tokenSub: "google-robin",
			createdAt: now,
			updatedAt: now,
		});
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
		...(attached
			? [
					row(mailbox, {
						providerId: "google-gmail",
						connectionScope: "user",
						personalOwnerUserId: OWNER,
						connectionInstanceId: ACCOUNT,
						resourceType: "mailbox",
						providerResourceId: "robin@example.test",
						name: "Gmail: robin@example.test",
					}),
				]
			: []),
	])
		await confirmWorkspaceFileResource(db, resource);
	const workspaceId = workspace.id;
	const access = { workspaceId, resourceId: mailbox };
	return {
		...fixture,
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
		const { db, readConsent, owner } = await setupWorkspace({
			attached: false,
		});
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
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

describe("access after the account is reconnected", () => {
	const reconnected = ["grant-1", "grant-2"];
	async function setup() {
		const fixture = await setupWorkspace();
		const { db, owner, workspaceId } = fixture;
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: TEDI,
			organizationId: "org-1",
			name: "Inbox helper",
			slug: "inbox-helper",
		});
		mocks.realConsent = true;
		vi.spyOn(
			namedConnectionTokens,
			"fetchPersonalConnectionToken",
		).mockImplementation(async (_env, { externalIdentifier }) => {
			const [account] = await db
				.select()
				.from(connectionInstances)
				.where(eq(connectionInstances.id, externalIdentifier.slice(6)));
			return {
				id: account!.tokenIds.at(-1)!,
				tokenSub: account!.tokenSub!,
				accessToken: "fixture-token",
				scopes: [],
			};
		});
		const setAccount = (
			values: Partial<typeof connectionInstances.$inferInsert>,
		) =>
			db
				.update(connectionInstances)
				.set(values)
				.where(eq(connectionInstances.id, ACCOUNT));
		const shown = async (skillId = FACTORY) =>
			(await owner.schedules.list({ workspaceId })).items.find(
				(item) => item.skillId === skillId,
			)?.personalRead;
		const active = () =>
			db
				.select()
				.from(personalResourceDelegations)
				.where(isNull(personalResourceDelegations.revokedAt));
		return { ...fixture, setAccount, shown, active };
	}
	/** A second Gmail of the same person, older than the attached one. */
	async function addOtherAccount({
		db,
	}: Pick<Awaited<ReturnType<typeof createEnv>>, "db">) {
		const id = "10000000-0000-4000-8000-0000000000c2";
		await db.insert(connectionInstances).values({
			id,
			ownerUserId: OWNER,
			providerId: "google-gmail",
			label: "Private",
			tokenIds: ["other-grant"],
			tokenSub: "google-robin-private",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		return id;
	}

	it("shows the dead permission as lapsed and renews it for that account on one call", async () => {
		const {
			owner,
			readConsent,
			setAccess,
			setAccount,
			shown,
			active,
			...rest
		} = await setup();
		await addOtherAccount(rest);
		const before = await setAccess("organise");
		expect(await shown(ACTIONS)).toMatchObject({
			level: "organise",
			lapsed: null,
		});
		await setAccount({ tokenIds: reconnected });

		const dead = before.skills.find((row) => row.skillId === FACTORY)!.grantId!;
		expect(await shown()).toMatchObject({
			grantId: null,
			level: "none",
			lapsed: {
				grantId: dead,
				reason: "reconnected",
				level: "read",
				accountName: "Work",
			},
		});
		await expect(
			owner.schedules.runNow(runRequest(rest.workspaceId, FACTORY)),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.runtime).not.toHaveBeenCalled();

		// The owner's list for every Gmail account still leaves this skill out.
		const limit = (
			policy: Parameters<typeof setPersonalConnectionConsumerGrants>[4],
		) =>
			setPersonalConnectionConsumerGrants(
				rest.db,
				OWNER,
				"org-1",
				"google-gmail",
				policy,
			);
		await limit({ mode: "selected", tediIds: [], skills: [] });
		await expect(
			owner.schedules.allowPersonalRead({ ...readConsent, renewGrantId: dead }),
		).resolves.toMatchObject({ status: "allowed", blockedBy: ["app"] });
		expect(await shown()).toMatchObject({ level: "read", blockedBy: ["app"] });
		await limit({ mode: "selected", tediIds: [TEDI], skills: [] });
		expect(await shown()).toMatchObject({
			level: "read",
			lapsed: null,
			blockedBy: [],
		});
		// Only the clicked skill is renewed, and its dead permission is gone.
		expect(await shown(ACTIONS)).toMatchObject({
			level: "none",
			lapsed: { level: "organise" },
		});
		const renewed = (await active()).filter((row) => row.skillId === FACTORY);
		expect(renewed).toMatchObject([
			{ connectionInstanceId: ACCOUNT, accountSubject: "google-robin" },
		]);
		await expect(
			owner.schedules.allowPersonalRead({ ...readConsent, renewGrantId: dead }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("replaces a dead permission when the same level is chosen again", async () => {
		const { setAccess, setAccount, shown, active } = await setup();
		const before = await setAccess("read");
		await setAccount({ tokenIds: reconnected });
		const after = await setAccess("read");
		expect(after.skills.map((row) => row.grantId)).not.toEqual(
			before.skills.map((row) => row.grantId),
		);
		expect(await shown()).toMatchObject({ level: "read", lapsed: null });
		expect(await active()).toHaveLength(2);
	});

	it("never moves a permission to another account attached in its place", async () => {
		const { db, owner, readConsent, access, setAccess, shown, active } =
			await setup();
		const other = await addOtherAccount({ db });
		await setAccess("read");
		await db
			.update(osWorkspaceResources)
			.set({ connectionInstanceId: other })
			.where(eq(osWorkspaceResources.id, access.resourceId));
		const lapsed = (await shown())!.lapsed!;
		expect(lapsed).toMatchObject({
			reason: "account_changed",
			accountName: "Private",
		});
		await expect(
			owner.schedules.allowPersonalRead({
				...readConsent,
				renewGrantId: lapsed.grantId,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			(await active()).every((row) => row.connectionInstanceId === ACCOUNT),
		).toBe(true);
	});

	it("asks to connect a disconnected account instead of using another one", async () => {
		const { owner, readConsent, setAccess, setAccount, shown, active, db } =
			await setup();
		await addOtherAccount({ db });
		await setAccess("read");
		await setAccount({ tokenIds: [] });
		const lapsed = (await shown())!.lapsed!;
		expect(lapsed.reason).toBe("disconnected");
		for (const request of [
			readConsent,
			{ ...readConsent, renewGrantId: lapsed.grantId },
		])
			await expect(
				owner.schedules.allowPersonalRead(request),
			).resolves.toMatchObject({ status: "not_connected" });
		expect(
			(await active()).every((row) => row.connectionInstanceId === ACCOUNT),
		).toBe(true);
	});

	it("reads the attached account, and refuses to guess when none is attached", async () => {
		const { db, owner, readConsent, access, active } = await setup();
		await addOtherAccount({ db });
		await owner.schedules.allowPersonalRead(readConsent);
		expect(await active()).toMatchObject([{ connectionInstanceId: ACCOUNT }]);
		await db
			.delete(osWorkspaceResources)
			.where(eq(osWorkspaceResources.id, access.resourceId));
		await expect(
			owner.schedules.allowPersonalRead(readConsent),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await active()).toHaveLength(1);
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
			const fixture = await setupWorkspace();
			const { workspaceId, access, readConsent } = fixture;
			const { schedules } = member(fixture, sub, {
				organizationId,
				permissions,
			});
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
		const fixture = await setupWorkspace();
		const { db, workspaceId, access, readConsent, setAccess } = fixture;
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
		const { schedules } = member(fixture, OTHER);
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

it("discloses the task payer without exposing billing figures to a member", async () => {
	const fixture = await setupWorkspace();
	const input = {
		workspaceId: fixture.workspaceId,
		conversationId: "sample-chat",
	};
	const previewChatScheduleCost = vi.fn().mockResolvedValue("tedix_credits");
	Object.assign(fixture.env, {
		WORKSPACE_RUNTIME: { previewChatScheduleCost },
	});
	const preview = (permissions: string[]) =>
		member(fixture, OWNER, { permissions }).schedules.previewChatCost(input);

	await expect(preview(["os:read"])).resolves.toEqual({
		route: "tedix_credits",
	});
	await expect(preview(["os:read", "billing:read"])).resolves.toEqual({
		route: "tedix_credits",
		creditsPerRun: NOMINAL_TURN_CREDITS,
	});
	previewChatScheduleCost.mockResolvedValue("organization_provider");
	await expect(preview(["os:read", "billing:read"])).resolves.toEqual({
		route: "organization_provider",
	});
	previewChatScheduleCost.mockResolvedValue(null);
	await expect(preview(["os:read"])).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});

it("lets the offline demo update a reminder but never run a scheduled task", async () => {
	const fixture = await setupWorkspace();
	const { workspaceId } = fixture;
	const reminder = crypto.randomUUID();
	const task = crypto.randomUUID();
	const changePersonSchedule = vi.fn().mockResolvedValue({ updated: true });
	Object.assign(fixture.env, {
		ENVIRONMENT: "development",
		TEDIX_DEMO_SENDING_OFF: "true",
		WORKSPACE_RUNTIME: {
			listPersonSchedules: vi.fn().mockResolvedValue([
				{ id: reminder, kind: "reminder" },
				{ id: task, kind: "task" },
			]),
			changePersonSchedule,
		},
	});
	const { schedules } = member(fixture, OWNER);
	const run = (id: string) =>
		schedules.updateChat({ workspaceId, id, change: { action: "run_now" } });
	await expect(run(task)).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(changePersonSchedule).not.toHaveBeenCalled();
	await expect(run(reminder)).resolves.toEqual({ updated: true });
	expect(changePersonSchedule).toHaveBeenCalledOnce();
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

	it("shows scheduled run prices and the person only with usage access", async () => {
		const fixture = await createEnv();
		const { db } = fixture;
		fixture.env.ENVIRONMENT = "development";
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: TEDI,
			organizationId: "org-1",
			name: "Inbox helper",
			slug: "inbox-helper",
			ownerUserId: OWNER,
		});
		await db.insert(skillEntries).values({
			id: FACTORY,
			organizationId: "org-1",
			tediId: TEDI,
			title: "Inbox factory",
			content: "# Inbox factory",
		});
		await db.insert(skillSchedules).values({
			id: "schedule-1",
			organizationId: "org-1",
			skillId: FACTORY,
			tediId: TEDI,
			cron: "0 8 * * *",
			params: {},
			nextFireAt: "2026-11-25T08:00:00.000Z",
		});
		const older = "2026-11-22T08:00:00.000Z";
		const priced = "2026-11-23T08:00:00.000Z";
		const missing = "2026-11-24T08:00:00.000Z";
		const manual = "2026-11-24T09:00:00.000Z";
		await db.insert(skillRuns).values(
			[
				{ id: "older", startedAt: older, createdBy: "schedule" },
				{ id: "priced", startedAt: priced, createdBy: "schedule" },
				{ id: "missing", startedAt: missing, createdBy: "schedule" },
				{ id: "manual", startedAt: manual, createdBy: `user:${OWNER}` },
			].map((run) => ({
				organizationId: "org-1",
				tediId: TEDI,
				skillId: FACTORY,
				skillRevision: 1,
				workflowInstanceId: `workflow-${run.id}`,
				runtimeEnvironment: "development" as const,
				status: "completed" as const,
				...run,
			})),
		);
		await db.insert(tediCallCosts).values(
			[
				{ runId: "priced", estimatedCostUsd: 0.125, orgId: "org-1" },
				{ runId: "older", estimatedCostUsd: 0, orgId: "org-1" },
				{ runId: "missing", estimatedCostUsd: 1, orgId: "org-1" },
				{ runId: "missing", estimatedCostUsd: null, orgId: "org-1" },
				{ runId: "priced", estimatedCostUsd: 9, orgId: "org-2" },
			].map((call, index) => ({
				id: `schedule-call-${index}`,
				gatewayLogId: `schedule-log-${index}`,
				gatewayId: "gateway",
				model: "model",
				snapshotAt: priced,
				costBasis:
					call.estimatedCostUsd === null
						? ("unknown" as const)
						: ("gateway_reported" as const),
				...call,
			})),
		);
		const permissions = ["os:read", "tedis:read"];
		const list = async (grants: string[]) =>
			(
				await member(fixture, OWNER, { permissions: grants }).schedules.listAll(
					{ page: 0 },
				)
			).items.find((item) => item.id === FACTORY);
		const allowed = await list([...permissions, "billing:read"]);
		expect(allowed).toMatchObject({
			lastResult: { skillRunId: "manual" },
			usage: {
				runsFor: "robin@example.test",
				recentRuns: [
					{ at: missing, cost: null },
					{ at: priced, cost: { providerUsd: 0.125 } },
					{ at: older, cost: { providerUsd: 0 } },
				],
			},
		});
		expect(await list(permissions)).toEqual(
			Object.fromEntries(
				Object.entries(allowed ?? {}).filter(([key]) => key !== "usage"),
			),
		);
	});

	it("runs a scheduled skill early with exactly its schedule's params", async () => {
		const { db, workspaceId, owner } = await setupWorkspace();
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: TEDI,
			organizationId: "org-1",
			name: "Inbox helper",
			slug: "inbox-helper",
		});
		await db.insert(skillEntries).values({
			id: FACTORY,
			organizationId: "org-1",
			tediId: TEDI,
			title: "Inbox factory",
			content: "# Inbox factory",
		});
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

	it("identifies an instruction-only skill before dispatch", async () => {
		const { workspaceId, owner } = await setupWorkspace();
		mocks.skills.set(FACTORY, { ...skill(FACTORY, []), files: {} });
		await expect(
			owner.schedules.runNow(runRequest(workspaceId, FACTORY)),
		).rejects.toMatchObject({
			cause: { reason: "workspace_skill_no_workflow" },
		});
		expect(mocks.runtime).not.toHaveBeenCalled();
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
