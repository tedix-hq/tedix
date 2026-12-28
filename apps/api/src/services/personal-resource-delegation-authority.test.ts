import * as subscriptions from "@tedix/db/queries/provider-events";
import { createRouterClient } from "@orpc/server";
import * as organizations from "@tedix/db/queries/organizations/records";
import * as tools from "@tedix/db/queries/tools/app-tools";
import { fetchTediToken } from "../rpc/routers/connections/tedi-token";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as accounts from "@tedix/db/queries/connection-instances";
import * as members from "@tedix/db/queries/member-reads";
import * as resources from "@tedix/db/queries/os-workspaces/resources";
import * as workspaces from "@tedix/db/queries/os-workspaces/workspaces";
import * as tedis from "@tedix/db/queries/tedi-reads";
import * as skills from "@tedix/db/queries/cognitive/skill-lookups";
import * as runs from "@tedix/db/queries/skill-runs/reports";
import * as artifacts from "@tedix/db/queries/artifact-reads";
import * as consents from "@tedix/db/queries/personal-resource-delegations";
import * as vault from "../rpc/routers/connections/connection-candidates";
import type { BaseContext } from "../rpc/orpc";
import {
	personalConnectionGrantFingerprint,
	validatePersonalDelegationToken,
} from "./personal-resource-delegation-authority";
import { preparePersonalResourceDelegation } from "./personal-resource-delegation-consent";
import {
	authorizePersonalDerivedSource,
	authorizePersonalResourceDelegation,
	validatePersonalRunSources,
} from "./personal-resource-delegation-run";
import { personalDelegationSource } from "./personal-resource-delegation-source";
import { resolvePersonalSubscriptionCredential } from "./personal-resource-delegation-subscription";
const id = "10000000-0000-4000-8000-000000000001";
const doc =
	"---\ncapabilities:\n  mcp:\n    google: [list_events]\n---\nCalendar skill";
const input = {
	tediId: id,
	skillId: id,
	skillRevision: 1,
	workspaceId: id,
	resourceId: id,
	connectionInstanceId: id,
	operations: ["read"],
	toolIds: ["list_events"],
	expiresAt: "2099-01-01T00:00:00Z",
};
const use = {
	delegationId: id,
	tediId: id,
	skillId: id,
	skillRevision: 1,
	workspaceId: id,
	resourceId: id,
	connectionInstanceId: id,
	providerId: "google",
	providerResourceId: "calendar-a",
	operation: "read",
	toolId: "list_events",
	requiredScopes: ["read"],
};
function context(background = false) {
	return {
		authType: background ? "service-binding" : "user",
		tediId: background ? id : undefined,
		tediScopes: background ? ["connections.read"] : undefined,
		organizationId: id,
		db: {},
		env: { ENVIRONMENT: "production" },
		headers: new Headers(
			background
				? {
						"X-Tedix-Mcp-Tool-Id": "list_events",
						"X-Tedix-Skill-Run-Id": id,
						"X-Tedix-Workflow-Execution-Epoch": "2",
					}
				: {},
		),
		user: background ? undefined : { sub: "alice" },
	} as unknown as BaseContext;
}
let account: Record<string, unknown>,
	resource: Record<string, unknown>,
	run: Record<string, unknown>,
	consent: Record<string, unknown>;

function accessEnvelope() {
	return {
		version: 1 as const,
		sources: [personalDelegationSource(consent as never)],
	};
}

function activeSkill(content = doc, revision = 1) {
	return { id, revision, content, lifecycleState: "active" } as never;
}

beforeEach(async () => {
	vi.restoreAllMocks();
	account = {
		id,
		ownerUserId: "alice",
		organizationId: null,
		providerId: "google",
		tokenSub: "subject",
		tokenIds: ["grant"],
	};
	resource = {
		id,
		workspaceId: id,
		organizationId: id,
		status: "active",
		connectionScope: "user",
		providerId: "google",
		providerResourceId: "calendar-a",
		resourceType: "calendar",
		personalOwnerUserId: "alice",
		connectionInstanceId: id,
		requiredScopes: '["read"]',
	};
	run = {
		id,
		organizationId: id,
		tediId: id,
		skillId: id,
		skillRevision: 1,
		status: "running",
		executionEpoch: 2,
		workflowInstanceId: "workflow",
		workflowSource: "source",
		skillDoc: doc,
	};
	consent = {
		...input,
		id,
		organizationId: id,
		ownerUserId: "alice",
		providerId: "google",
		providerResourceId: "calendar-a",
		resourceType: "calendar",
		requiredScopes: ["read"],
		accountSubject: "subject",
		grantFingerprint: await personalConnectionGrantFingerprint(["grant"]),
		createdAt: "2026-10-01",
		revokedAt: null,
	};
	run.resourceAccessEnvelope = accessEnvelope();
	vi.spyOn(accounts, "getConnectionInstance").mockImplementation(
		async () => account as never,
	);
	vi.spyOn(members, "getMemberByUserId").mockResolvedValue({
		status: "active",
	} as never);
	vi.spyOn(resources, "getOsWorkspaceResourceCopy").mockImplementation(
		async () => resource as never,
	);
	vi.spyOn(workspaces, "getOsWorkspace").mockResolvedValue({
		status: "active",
	} as never);
	vi.spyOn(tedis, "getTediByIdForOrganization").mockResolvedValue({
		id,
		retiredAt: null,
	} as never);
	vi.spyOn(skills, "getSkillEntry").mockResolvedValue(activeSkill());
	vi.spyOn(runs, "getSkillRun").mockImplementation(async () => run as never);
	vi.spyOn(consents, "getPersonalResourceDelegation").mockImplementation(
		async () => consent as never,
	);
	vi.spyOn(
		consents,
		"listActiveOwnerSkillPersonalResourceDelegations",
	).mockImplementation(async () =>
		consent.revokedAt ? [] : [consent as never],
	);
	vi.spyOn(vault, "fetchNamedConnection").mockResolvedValue({
		id: "grant",
		tokenSub: "subject",
		scopes: ["read"],
		accessToken: "secret",
	} as never);
});
describe("explicit personal-resource delegation authority", () => {
	it("rejects disconnected accounts before a vault lookup can revive grants", async () => {
		account.tokenIds = [];
		await expect(
			preparePersonalResourceDelegation(context(), input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(vault.fetchNamedConnection).not.toHaveBeenCalled();
	});
	it.each([{ toolIds: ["delete_events"] }, { expiresAt: "2000-01-01" }])(
		"rejects consent with an undeclared tool or past expiry: %j",
		async (patch) => {
			await expect(
				preparePersonalResourceDelegation(context(), { ...input, ...patch }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it.each([{ tokenSub: "other" }, { scopes: [] }, { id: "new-grant" }])(
		"rejects token metadata outside the approved consent: %j",
		(patch) => {
			const token = {
				id: "grant",
				tokenSub: "subject",
				scopes: ["read"],
				...patch,
			};
			expect(() =>
				validatePersonalDelegationToken(
					{ accountSubject: "subject", requiredScopes: ["read"] },
					token,
					["grant"],
					token.id,
				),
			).toThrow();
		},
	);
	it("requires a trusted worker to use consent", async () => {
		await expect(
			authorizePersonalResourceDelegation(context(), use),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("admits a queued projection only after this exact execution epoch started", async () => {
		run.status = "queued";
		const startedMarkers = new Set(["epochs/1/started.json"]);
		vi.spyOn(artifacts, "getRunArtifact").mockImplementation(
			async (_db, scope, runId, path) =>
				scope.organizationId === id && runId === id && startedMarkers.has(path)
					? ({ outcome: "success" } as never)
					: null,
		);
		const ctx = context(true);
		const stored = personalDelegationSource(consent as never);
		await expect(
			authorizePersonalResourceDelegation(ctx, use),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await authorizePersonalDerivedSource(ctx, stored)).toBe(false);
		startedMarkers.add("epochs/2/started.json");
		await expect(
			authorizePersonalResourceDelegation(ctx, use),
		).resolves.toMatchObject({ ownerUserId: "alice" });
		expect(await authorizePersonalDerivedSource(ctx, stored)).toBe(true);
		const stale = context(true);
		stale.headers.set("X-Tedix-Workflow-Execution-Epoch", "1");
		await expect(
			authorizePersonalResourceDelegation(stale, use),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await authorizePersonalDerivedSource(stale, stored)).toBe(false);
		run.status = "completed";
		await expect(
			authorizePersonalResourceDelegation(ctx, use),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await authorizePersonalDerivedSource(ctx, stored)).toBe(false);
	});
	it("uses an existing read grant after skill edits despite app-wide Gmail write scopes", async () => {
		const readScope = "https://www.googleapis.com/auth/gmail.readonly";
		const appScopes = [
			readScope,
			"https://www.googleapis.com/auth/gmail.modify",
		];
		const gmailDoc =
			"---\ncapabilities:\n  mcp:\n    google_gmail: [search_threads, label_thread]\n---\nGmail skill";
		Object.assign(resource, {
			providerId: "google-gmail",
			resourceType: "mailbox",
			providerResourceId: "alice@example.test",
			requiredScopes: JSON.stringify([readScope]),
		});
		Object.assign(consent, {
			providerId: resource.providerId,
			resourceType: resource.resourceType,
			providerResourceId: resource.providerResourceId,
			requiredScopes: [readScope],
			toolIds: ["search_threads"],
			skillRevision: 5,
		});
		Object.assign(run, {
			skillRevision: 9,
			skillDoc: gmailDoc,
			resourceAccessEnvelope: accessEnvelope(),
		});
		vi.mocked(skills.getSkillEntry).mockResolvedValue(
			activeSkill(gmailDoc, 10),
		);
		vi.spyOn(tedis, "getTediOrganizationId").mockResolvedValue(id);
		vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
			id,
			descopeTenantId: "tenant-example",
		} as never);
		vi.spyOn(tools, "getToolByAppAndToolIdForOrganization").mockImplementation(
			async (_db, { toolId }) =>
				({ enabled: true, config: { mcpToolName: toolId } }) as never,
		);
		vi.mocked(vault.fetchNamedConnection).mockResolvedValue({
			id: "grant",
			tokenSub: "subject",
			scopes: appScopes,
			accessToken: "secret",
		} as never);
		const ctx = context(true);
		ctx.headers.set("X-Tedix-Mcp-Tool-Id", "search_threads");
		ctx.headers.set("X-Service-Binding", "true");
		const client = createRouterClient({ fetchTediToken }, { context: ctx });
		const request = {
			tediId: id,
			providerId: "google-gmail",
			scope: "user" as const,
			scopes: appScopes,
			delegatedToolUse: { appId: id, arguments: { query: "newer_than:3d" } },
		};
		await expect(client.fetchTediToken(request)).resolves.toEqual({
			accessToken: "secret",
			scopes: [readScope],
			selectedCredential: {
				scope: "user",
				organizationId: id,
				providerId: "google-gmail",
				userId: "alice",
				connectionInstanceId: id,
			},
		});
		expect(vault.fetchNamedConnection).toHaveBeenLastCalledWith(
			expect.anything(),
			{ userId: "alice", consent: "verified-owner-consent" },
			"google-gmail",
			id,
			[readScope],
		);
		ctx.headers.set("X-Tedix-Mcp-Tool-Id", "label_thread");
		await expect(
			client.fetchTediToken({
				...request,
				delegatedToolUse: {
					appId: id,
					arguments: { threadId: "thread-a", labelIds: ["Label_1"] },
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it.each([
		["revocation", () => Object.assign(consent, { revokedAt: "2026-10-02" })],
		["expiry", () => Object.assign(consent, { expiresAt: "2000-01-01" })],
		["disconnect", () => Object.assign(account, { tokenIds: [] })],
		["reconnect", () => Object.assign(account, { tokenIds: ["new-grant"] })],
		[
			"resource change",
			() => Object.assign(resource, { providerResourceId: "calendar-b" }),
		],
		["restart", () => Object.assign(run, { restartRequestedAt: "2026-10-02" })],
		[
			"withdrawn membership",
			() =>
				vi
					.mocked(members.getMemberByUserId)
					.mockResolvedValue({ status: "inactive" } as never),
		],
		[
			"archived skill",
			() =>
				vi
					.mocked(skills.getSkillEntry)
					.mockResolvedValue({ lifecycleState: "archived" } as never),
		],
	] as const)(
		"fails closed on %s after an earlier successful call",
		async (_reason, change) => {
			const ctx = context(true);
			await authorizePersonalResourceDelegation(ctx, use);
			change();
			await expect(
				authorizePersonalResourceDelegation(ctx, use),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("denies a grant to another skill or another worker", async () => {
		const otherSkill = "20000000-0000-4000-8000-000000000002";
		run.skillId = otherSkill;
		await expect(
			authorizePersonalResourceDelegation(context(true), {
				...use,
				skillId: otherSkill,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		run.skillId = id;
		const otherWorker = "30000000-0000-4000-8000-000000000003";
		run.tediId = otherWorker;
		const ctx = context(true);
		(ctx as { tediId?: string }).tediId = otherWorker;
		await expect(
			authorizePersonalResourceDelegation(ctx, { ...use, tediId: otherWorker }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it.each([
		{ providerResourceId: "calendar-b" },
		{ operation: "delete" },
		{ connectionInstanceId: "other" },
	])(
		"cannot substitute the resource, account or operation: %j",
		async (patch) => {
			await expect(
				authorizePersonalResourceDelegation(context(true), {
					...use,
					...patch,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
});

describe("admitted personal source boundaries", () => {
	it("rejects a caller source whose consent is revoked before admission", async () => {
		const request = {
			tediId: id,
			skillId: id,
			resourceAccessEnvelope: accessEnvelope(),
		};
		await expect(
			validatePersonalRunSources(context(), request),
		).resolves.toEqual(request.resourceAccessEnvelope);
		consent.revokedAt = "2026-10-01";
		await expect(
			validatePersonalRunSources(context(), request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("cannot use a consent unless this running run was admitted with its source", async () => {
		run.resourceAccessEnvelope = { version: 1, sources: [] };
		await expect(
			authorizePersonalResourceDelegation(context(true), use),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("lets a skill run read its derived output while the owner grant covers the operation", async () => {
		const stored = personalDelegationSource(consent as never);
		expect(await authorizePersonalDerivedSource(context(true), stored)).toBe(
			true,
		);
		expect(
			await authorizePersonalDerivedSource(context(true), {
				...stored,
				operations: ["write"],
			}),
		).toBe(false);
	});
	it("keeps derived output readable for the owner after revoke, never for others", async () => {
		const stored = personalDelegationSource(consent as never);
		consent.revokedAt = "2026-10-01";
		expect(await authorizePersonalDerivedSource(context(), stored)).toBe(true);
		expect(await authorizePersonalDerivedSource(context(true), stored)).toBe(
			false,
		);
		const reader = context();
		reader.user = { sub: "bob" } as never;
		expect(await authorizePersonalDerivedSource(reader, stored)).toBe(false);
	});
	it("does not let another worker skill read a derived output", async () => {
		const stored = personalDelegationSource(consent as never);
		run.skillId = "20000000-0000-4000-8000-000000000002";
		expect(await authorizePersonalDerivedSource(context(true), stored)).toBe(
			false,
		);
	});
});
describe("standing personal subscription authority", () => {
	const request = { subscriptionId: id, organizationId: id };

	function setup() {
		consent.operations = ["read", "subscribe"];
		const row = {
			id,
			organizationId: id,
			connectionScope: "user",
			personalOwnerUserId: "alice",
			workspaceId: id,
			workspaceResourceId: id,
			delegationId: id,
			executionToolId: "list_events",
			resourceDelegationIds: [id],
			connectionInstanceId: id,
			tediId: id,
			skillId: id,
			skillRevision: 1,
			providerId: "google",
			resourceKey: "calendar-a",
			status: "registering",
		};
		vi.spyOn(subscriptions, "getProviderEventSubscription").mockResolvedValue(
			row as never,
		);
		return row;
	}
	it("rejects ambient worker token fallback and changed persisted watch", async () => {
		const row = setup();
		await expect(
			resolvePersonalSubscriptionCredential(context(true), request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		vi.mocked(subscriptions.getProviderEventSubscription)
			.mockResolvedValueOnce(row as never)
			.mockResolvedValueOnce({ ...row, status: "disabled" } as never);
		await expect(
			resolvePersonalSubscriptionCredential(context(), request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("fails before fetching credentials when any selected consent is absent", async () => {
		const row = setup();
		row.resourceDelegationIds.push("10000000-0000-4000-8000-000000000002");
		vi.mocked(consents.getPersonalResourceDelegation).mockImplementation(
			async (_db, args) => (args.id === id ? (consent as never) : null),
		);
		await expect(
			resolvePersonalSubscriptionCredential(context(), request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(vault.fetchNamedConnection).not.toHaveBeenCalled();
	});
});

describe("owner-delegated local session activity", () => {
	const toolId = "list_agent_session_activity";
	function local() {
		const skillDoc =
			"---\ncapabilities:\n  mcp:\n    tedix: [list_agent_session_activity]\n---\nSession analysis";
		Object.assign(resource, {
			providerId: "tedix-session-activity",
			resourceType: "session_activity",
			providerResourceId: "canonical-alice",
			requiredScopes: "[]",
		});
		Object.assign(consent, {
			providerId: resource.providerId,
			resourceType: resource.resourceType,
			providerResourceId: "canonical-alice",
			accountSubject: "canonical-alice",
			grantFingerprint: id,
			toolIds: [toolId],
			requiredScopes: [],
		});
		vi.mocked(members.getMemberByUserId).mockResolvedValue({
			status: "active",
			userId: "canonical-alice",
		} as never);
		const workspace = {
			status: "active",
			visibility: "private",
			ownerUserId: "alice",
		};
		vi.mocked(workspaces.getOsWorkspace).mockResolvedValue(workspace as never);
		vi.mocked(skills.getSkillEntry).mockResolvedValue(activeSkill(skillDoc));
		run.skillDoc = skillDoc;
		run.resourceAccessEnvelope = accessEnvelope();
		const ctx = context(true);
		ctx.tediScopes = ["mcp:work.read"];
		ctx.headers.set("X-Tedix-Mcp-Tool-Id", toolId);
		const operation = {
			...use,
			providerId: "tedix-session-activity",
			providerResourceId: "canonical-alice",
			toolId,
			requiredScopes: [],
		};
		return { ctx, operation, workspace };
	}
	it("the signed-in owner grants just the internal read, without OAuth", async () => {
		local();
		const ctx = context();
		ctx.userId = "canonical-alice";
		const request = { ...input, toolIds: [toolId] };
		const grant = await preparePersonalResourceDelegation(ctx, request);
		expect(grant).toMatchObject({
			accountSubject: "canonical-alice",
			ownerUserId: "alice",
			operations: ["read"],
			requiredScopes: [],
		});
		expect(accounts.getConnectionInstance).not.toHaveBeenCalled();
		expect(vault.fetchNamedConnection).not.toHaveBeenCalled();
		await expect(
			preparePersonalResourceDelegation(ctx, {
				...request,
				operations: ["modify"],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			preparePersonalResourceDelegation(context(true), request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("denies further session activity reads when the workspace owner changes", async () => {
		const { ctx, operation, workspace } = local();
		await expect(
			authorizePersonalResourceDelegation(ctx, operation),
		).resolves.toMatchObject({ ownerUserId: "alice" });
		workspace.ownerUserId = "bob";
		await expect(
			authorizePersonalResourceDelegation(ctx, operation),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
