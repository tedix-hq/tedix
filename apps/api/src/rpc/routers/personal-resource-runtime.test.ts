import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createRouterClient } from "@orpc/server";
import * as accounts from "@tedix/db/queries/connection-instances";
import * as members from "@tedix/db/queries/member-reads";
import * as resources from "@tedix/db/queries/os-workspaces/resources";
import * as workspaces from "@tedix/db/queries/os-workspaces/workspaces";
import * as tedis from "@tedix/db/queries/tedi-reads";
import * as skills from "@tedix/db/queries/cognitive/skill-lookups";
import * as runs from "@tedix/db/queries/skill-runs/reports";
import * as consents from "@tedix/db/queries/personal-resource-delegations";
import * as providerSettings from "@tedix/db/queries/organizations/provider-settings";
import * as organizations from "@tedix/db/queries/organizations/records";
import * as tools from "@tedix/db/queries/tools/app-tools";
import * as providers from "@tedix/db/queries/connection-providers";
import * as connectionAuth from "@tedix/auth/connections";
import * as connectionTokenScopes from "@tedix/auth/connection-token-scopes";
import * as vault from "./connections/connection-candidates";
import { personalConnectionGrantFingerprint } from "../../services/personal-resource-delegation-authority";
import { personalDelegationSource } from "../../services/personal-resource-delegation-source";
import type { BaseContext } from "../orpc";
import { connectionsContractRouter } from "./connections";
const id = "10000000-0000-4000-8000-000000000001";
const doc =
	"---\ncapabilities:\n  mcp:\n    google: [list_events]\n---\nCalendar";
let consent: Record<string, unknown>, run: Record<string, unknown>;
function context() {
	return {
		authType: "service-binding",
		tediId: id,
		tediScopes: ["connections.read"],
		organizationId: id,
		db: {},
		env: {
			ENVIRONMENT: "production",
			DESCOPE_PROJECT_ID: "P1",
			DESCOPE_MANAGEMENT_KEY: "K1",
		},
		url: new URL("https://api/rpc"),
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Mcp-Tool-Id": "list_events",
			"X-Tedix-Skill-Run-Id": id,
			"X-Tedix-Workflow-Execution-Epoch": "2",
		}),
	} as unknown as BaseContext;
}
function client(caller = context()) {
	return createRouterClient(connectionsContractRouter, { context: caller });
}
const input = {
	tediId: id,
	providerId: "google",
	scope: "user" as const,
	connectionInstanceId: id,
	delegatedToolUse: { appId: id, arguments: { calendarId: "calendar-a" } },
};
beforeEach(async () => {
	vi.restoreAllMocks();
	consent = {
		id,
		organizationId: id,
		ownerUserId: "alice",
		tediId: id,
		skillId: id,
		skillRevision: 1,
		workspaceId: id,
		resourceId: id,
		connectionInstanceId: id,
		providerId: "google",
		providerResourceId: "calendar-a",
		resourceType: "calendar",
		requiredScopes: ["read"],
		operations: ["read"],
		toolIds: ["list_events"],
		accountSubject: "subject",
		grantFingerprint: await personalConnectionGrantFingerprint(["grant"]),
		expiresAt: "2099-01-01T00:00:00Z",
		revokedAt: null,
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
		resourceAccessEnvelope: {
			version: 1,
			sources: [personalDelegationSource(consent as never)],
		},
	};
	vi.spyOn(tedis, "getTediOrganizationId").mockResolvedValue(id);
	vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
		id,
		descopeTenantId: "tenant",
	} as never);
	vi.spyOn(tedis, "getTediByIdForOrganization").mockResolvedValue({
		id,
		ownerUserId: "alice",
		retiredAt: null,
	} as never);
	vi.spyOn(members, "getMemberByUserId").mockResolvedValue({
		status: "active",
	} as never);
	vi.spyOn(workspaces, "getOsWorkspace").mockResolvedValue({
		id,
		status: "active",
	} as never);
	vi.spyOn(resources, "getOsWorkspaceResourceCopy").mockResolvedValue({
		id,
		workspaceId: id,
		organizationId: id,
		status: "active",
		connectionScope: "user",
		personalOwnerUserId: "alice",
		connectionInstanceId: id,
		providerId: "google",
		resourceType: "calendar",
		providerResourceId: "calendar-a",
		requiredScopes: '["read"]',
	} as never);
	vi.spyOn(accounts, "getConnectionInstance").mockResolvedValue({
		id,
		tokenSub: "subject",
		tokenIds: ["grant"],
	} as never);
	vi.spyOn(skills, "getSkillEntry").mockResolvedValue({
		id,
		revision: 1,
		lifecycleState: "active",
		content: doc,
	} as never);
	vi.spyOn(runs, "getSkillRun").mockResolvedValue(run as never);
	vi.spyOn(consents, "getPersonalResourceDelegation").mockResolvedValue(
		consent as never,
	);
	vi.spyOn(tools, "getToolByAppAndToolIdForOrganization").mockResolvedValue({
		enabled: true,
		config: {
			personalResourceBinding: {
				operation: "read",
				resourceType: "calendar",
				paths: [["calendarId"]],
			},
		},
	} as never);
	vi.spyOn(vault, "fetchNamedConnection").mockResolvedValue({
		id: "grant",
		tokenSub: "subject",
		accessToken: "secret",
		scopes: ["read"],
	});
});
describe("full personal credential router", () => {
	it("resolves only the admitted owner account and checks every use anew", async () => {
		const { fetchTediToken } = client();
		await expect(fetchTediToken(input)).resolves.toMatchObject({
			accessToken: "secret",
			selectedCredential: { userId: "alice", connectionInstanceId: id },
		});
		consent.revokedAt = "2026-10-01";
		await expect(fetchTediToken(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(vault.fetchNamedConnection).toHaveBeenCalledTimes(1);
	});
	it("denies calendar substitution and unknown reviewed mappings before token resolution", async () => {
		const { fetchTediToken } = client();
		await expect(
			fetchTediToken({
				...input,
				delegatedToolUse: {
					appId: id,
					arguments: { calendarId: "calendar-b" },
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		vi.mocked(tools.getToolByAppAndToolIdForOrganization).mockResolvedValue({
			enabled: true,
			config: {},
		} as never);
		await expect(fetchTediToken(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(vault.fetchNamedConnection).not.toHaveBeenCalled();
	});
	it("refuses a token for a different account subject", async () => {
		vi.mocked(vault.fetchNamedConnection).mockResolvedValue({
			id: "grant",
			tokenSub: "other",
			accessToken: "wrong",
			scopes: ["read"],
		});
		await expect(client().fetchTediToken(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("does not accept a tedi JWT as trusted workflow provenance", async () => {
		const caller = context();
		caller.authType = "tedi";
		caller.headers.delete("X-Service-Binding");
		await expect(client(caller).fetchTediToken(input)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(vault.fetchNamedConnection).not.toHaveBeenCalled();
	});
});
describe("hybrid credentials in a tedi run without personal consent", () => {
	const hybridInput = {
		tediId: id,
		providerId: "planetscale",
		scope: "hybrid" as const,
		preference: "user-first" as const,
		delegatedToolUse: { appId: id, arguments: {} },
	};
	beforeEach(() => {
		run.resourceAccessEnvelope = { version: 1, sources: [] };
		vi.spyOn(
			accounts,
			"getOrganizationConnectionAllowedResources",
		).mockResolvedValue(null);
		vi.spyOn(providerSettings, "getConnectionConsumerGrants").mockResolvedValue(
			{
				mode: "all",
			},
		);
		vi.spyOn(
			providers,
			"getConnectionProviderByDescopeAppId",
		).mockResolvedValue({ descopeAppId: "planetscale" } as never);
		vi.spyOn(connectionAuth, "fetchConnectionToken").mockResolvedValue({
			accessToken: "personal",
		} as never);
		vi.spyOn(
			connectionTokenScopes,
			"fetchConnectionTokenByScopes",
		).mockResolvedValue({
			accessToken: "personal",
		} as never);
		vi.spyOn(connectionAuth, "fetchTenantConnectionToken").mockResolvedValue({
			accessToken: "tenant-token",
		} as never);
	});
	afterEach(() => {
		expect(connectionAuth.fetchConnectionToken).not.toHaveBeenCalled();
		expect(
			connectionTokenScopes.fetchConnectionTokenByScopes,
		).not.toHaveBeenCalled();
	});
	it("resolves the organization credential and never a personal one", async () => {
		await expect(client().fetchTediToken(hybridInput)).resolves.toMatchObject({
			accessToken: "tenant-token",
		});
		expect(connectionAuth.fetchTenantConnectionToken).toHaveBeenCalledWith(
			expect.anything(),
			"planetscale",
			"tenant",
		);
	});
	it("refuses an ungranted organization credential without personal fallback", async () => {
		vi.mocked(providerSettings.getConnectionConsumerGrants).mockResolvedValue({
			mode: "selected",
			tediIds: [],
			skills: [],
		});
		await expect(client().fetchTediToken(hybridInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(connectionAuth.fetchTenantConnectionToken).not.toHaveBeenCalled();
	});

	it("names the missing organization connection instead of falling back to the owner", async () => {
		vi.mocked(connectionAuth.fetchTenantConnectionToken).mockResolvedValue(
			null as never,
		);
		await expect(client().fetchTediToken(hybridInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringMatching(
				/organization-level \(tenant\) connection/,
			),
		});
	});
	it("still refuses a personal-scope credential without admitted consent", async () => {
		await expect(
			client().fetchTediToken({ ...hybridInput, scope: "user" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(connectionAuth.fetchTenantConnectionToken).not.toHaveBeenCalled();
	});
});
