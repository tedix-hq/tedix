import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as instances from "@tedix/db/queries/connection-instances";
import * as organizations from "@tedix/db/queries/organizations/records";
import * as providers from "@tedix/db/queries/connection-providers";
import * as tools from "@tedix/db/queries/tools/app-tools";
import * as vault from "@tedix/auth/named-connection-tokens";
import type { ConnectionInstanceRow } from "@tedix/db/schema/connection-instances";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { BaseContext } from "../rpc/orpc";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";

const allowed = "11111111-1111-4111-8111-111111111111";
const outside = "22222222-2222-4222-8222-222222222222";
const owner = { organizationId: "org-a", tenantId: "tenant-a" };
const context = {
	db: {},
	headers: new Headers({ "X-Tedix-Mcp-Tool-Id": "fetch_page" }),
} as BaseContext;
const policy = [{ resourceType: "notion_page" as const, resourceId: allowed }];

function fixture(
	resources: ConnectionInstanceRow["allowedResources"],
	{
		providerId = "notion",
		toolName = "notion-fetch",
		mcpServerUrl,
		transport = "mcp",
	}: {
		providerId?: string;
		toolName?: string;
		mcpServerUrl?: string;
		transport?: string;
	} = {},
) {
	const instance: ConnectionInstanceRow = {
		id: "slot-a",
		ownerUserId: "owner-a",
		organizationId: owner.organizationId,
		providerId,
		label: "Selected resources",
		tokenIds: ["grant-a"],
		tokenSub: "subject-a",
		allowedResources: resources,
		createdAt: "now",
		updatedAt: "now",
	};
	const lookup = vi
		.spyOn(instances, "getConnectionInstance")
		.mockResolvedValue(instance);
	const tool = vi
		.spyOn(tools, "getToolByAppAndToolIdForOrganization")
		.mockResolvedValue({
			enabled: true,
			config: {
				transport,
				mcpToolName: toolName,
				mcpServerUrl,
				auth: { type: "connection", connectionId: providerId },
			},
		} as Awaited<
			ReturnType<typeof tools.getToolByAppAndToolIdForOrganization>
		>);
	const token = vi
		.spyOn(vault, "fetchNamedTenantConnectionToken")
		.mockResolvedValue({
			id: "grant-a",
			tokenSub: "subject-a",
			accessToken: "opaque",
			scopes: [],
		});
	return { token, tool, instance, lookup };
}

function fetchPage(
	args: JsonValue,
	options: { ctx?: BaseContext; reader?: { userId: string | null } } = {},
) {
	return fetchNamedConnection(
		options.ctx ?? context,
		owner,
		"notion",
		"slot-a",
		undefined,
		{ appId: "app-a", arguments: args },
		options.reader,
	);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("organization connection resource gate before token retrieval", () => {
	it("uses the connection organization's tool policy and blocks an unselected page", async () => {
		const { token, tool } = fixture(policy);
		await expect(fetchPage({ url: outside })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(token).not.toHaveBeenCalled();
		expect(tool).toHaveBeenCalledWith(context.db, {
			organizationId: "org-a",
			appId: "app-a",
			toolId: "fetch_page",
		});
	});
	it.each([allowed, `https://www.notion.so/${allowed.replaceAll("-", "")}`])(
		"allows the exact selected page %s",
		async (url) => {
			fixture(policy);
			await expect(fetchPage({ url })).resolves.toMatchObject({
				accessToken: "opaque",
			});
		},
	);
	it.each([
		{},
		{ url: [allowed, outside] },
		{ url: allowed, page_id: outside },
		{ url: `https://www.notion.so/${allowed}#${outside}` },
		{ url: `https://www.notion.so.evil.example/${allowed}` },
	] as JsonValue[])(
		"fails closed for malformed or ambiguous targets %j",
		async (args) => {
			const { token } = fixture(policy);
			await expect(fetchPage(args)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			expect(token).not.toHaveBeenCalled();
		},
	);
	it("denies an unreviewed operation even with an allowed id", async () => {
		const { token } = fixture(policy, { toolName: "notion-update-page" });
		await expect(fetchPage({ url: allowed })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(token).not.toHaveBeenCalled();
	});
	it("denies a malformed stored policy", async () => {
		const { token } = fixture({
			wrong: true,
		} as unknown as ConnectionInstanceRow["allowedResources"]);
		await expect(fetchPage({ url: allowed })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(token).not.toHaveBeenCalled();
	});
	it("requires both tool arguments and the gateway tool id", async () => {
		const { token } = fixture(policy);
		await expect(
			fetchNamedConnection(context, owner, "notion", "slot-a"),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			fetchPage(
				{ url: allowed },
				{ ctx: { ...context, headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(token).not.toHaveBeenCalled();
	});
	it("allows an unrestricted connection to serve a credential without tool context", async () => {
		fixture(null);
		await expect(
			fetchNamedConnection(context, owner, "notion", "slot-a"),
		).resolves.toMatchObject({
			accessToken: "opaque",
		});
	});
});

describe("own-access check on a live tool call through an organization account", () => {
	const reader = "member-b";
	function readerFixture({ providerStatus = 200, linked = true } = {}) {
		const { instance, token, lookup } = fixture(policy);
		const ownSlot: ConnectionInstanceRow = {
			...instance,
			id: "own-b",
			ownerUserId: reader,
			organizationId: null,
			tokenIds: ["grant-b"],
			tokenSub: "subject-b",
			allowedResources: null,
		};
		lookup.mockImplementation(async (_db, slotOwner, id) => {
			if (slotOwner.userId === reader && id === ownSlot.id) return ownSlot;
			if (
				slotOwner.organizationId === owner.organizationId &&
				id === instance.id
			)
				return instance;
		});
		vi.spyOn(instances, "listConnectionInstances").mockResolvedValue(
			linked ? [ownSlot] : [],
		);
		vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
			id: "org-a",
			metadata: {},
		} as Awaited<ReturnType<typeof organizations.getOrganizationById>>);
		vi.spyOn(
			providers,
			"getConnectionProviderByDescopeAppId",
		).mockResolvedValue({ category: "productivity" } as Awaited<
			ReturnType<typeof providers.getConnectionProviderByDescopeAppId>
		>);
		vi.spyOn(vault, "fetchPersonalConnectionToken").mockResolvedValue({
			id: "grant-b",
			tokenSub: "subject-b",
			accessToken: "reader-token",
			scopes: [],
		});
		const probe = vi.fn<typeof fetch>(
			async () => new Response("{}", { status: providerStatus }),
		);
		vi.stubGlobal("fetch", probe);
		return { token, probe };
	}
	const readPage = (userId: string | null = reader) =>
		fetchPage({ url: allowed }, { reader: { userId } });

	it("refuses a member whose own Notion account cannot open the page", async () => {
		const { token, probe } = readerFixture({ providerStatus: 404 });
		await expect(readPage()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("cannot open this resource"),
		});
		const [url, init] = probe.mock.calls[0]!;
		expect(String(url)).toBe(
			"https://api.notion.com/v1/blocks/11111111111141118111111111111111",
		);
		expect(new Headers(init?.headers).get("Authorization")).toBe(
			"Bearer reader-token",
		);
		expect(token).not.toHaveBeenCalled();
	});
	it("serves the organization token when the member's own account opens the page", async () => {
		readerFixture();
		await expect(readPage()).resolves.toMatchObject({ accessToken: "opaque" });
	});
	it("asks a member without a linked account to link it instead of returning data", async () => {
		const { token, probe } = readerFixture({ linked: false });
		await expect(readPage()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Link your own notion account"),
		});
		expect(probe).not.toHaveBeenCalled();
		expect(token).not.toHaveBeenCalled();
	});
	it("fails closed when no person stands behind the call", async () => {
		const { token } = readerFixture();
		await expect(readPage(null)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(token).not.toHaveBeenCalled();
	});
});

describe("GitHub repository limit before provider access", () => {
	const githubPolicy = [
		{
			resourceType: "github_repository" as const,
			resourceId: "example/repo-x",
		},
	];
	const args = {
		owner: "example",
		repo: "repo-x",
		method: "update",
		issue_number: 1,
		title: "Updated",
	};
	function githubFixture(transport = "mcp") {
		return fixture(githubPolicy, {
			providerId: "github",
			toolName: "issue_write",
			mcpServerUrl: "https://api.githubcopilot.com/mcp/",
			transport,
		});
	}
	const execute = (arguments_: JsonValue) =>
		fetchNamedConnection(context, owner, "github", "slot-a", undefined, {
			appId: "app-a",
			arguments: arguments_,
		});
	it("blocks another repository and honors revocation when the allowed call is replayed", async () => {
		const { instance, token } = githubFixture();
		await expect(execute({ ...args, repo: "repo-y" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(token).not.toHaveBeenCalled();
		await expect(execute(args)).resolves.toMatchObject({
			accessToken: "opaque",
		});

		token.mockClear();
		instance.allowedResources = [];
		await expect(execute(args)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(token).not.toHaveBeenCalled();
	});
	it("refuses a non-MCP transport before credential retrieval", async () => {
		const { token } = githubFixture("rpc");
		await expect(execute(args)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(token).not.toHaveBeenCalled();
	});
});
