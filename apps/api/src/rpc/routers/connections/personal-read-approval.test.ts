import { beforeEach, expect, it, vi } from "vite-plus/test";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { GMAIL_PRIVATE_READ_ENDPOINT } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import type { BaseContext } from "../../orpc";
import { resolvePersonalReadApproval } from "./personal-read-approval";

const fixture = vi.hoisted(() => ({
	approvals: new Map<
		string,
		{ id: string; status: string; resolvedBy?: string }
	>(),
	created: vi.fn(),
	consume: vi.fn(),
	fetch: vi.fn(),
	tool: vi.fn(),
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/consumption", () => ({
	consumeOwnerToolApproval: fixture.consume,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/lookup", () => ({
	findPersonalConnectionReadApproval: async (
		_db: unknown,
		{ fingerprint }: { fingerprint: string },
	) => fixture.approvals.get(fingerprint),
	getApprovalAnchor: async () => ({ id: "anchor" }),
}));
vi.mock("@tedix/db/queries/approvals/create", () => ({
	createApprovalRequest: async (
		_db: unknown,
		input: { id: string; payload: { fingerprint: string } },
	) => {
		fixture.created(input);
		fixture.approvals.set(input.payload.fingerprint, {
			id: input.id,
			status: "pending",
		});
	},
}));
vi.mock("@tedix/db/queries/connection-instances", () => ({
	getConnectionInstance: async (_db: unknown, _owner: unknown, id: string) =>
		id === "unowned"
			? undefined
			: { label: id, tokenSub: id, tokenIds: ["vault-slot"] },
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: async () => ({ status: "active", userId: "owner-id" }),
}));
vi.mock("@tedix/db/queries/tools/app-tools", () => ({
	getToolByAppAndToolIdForOrganization: fixture.tool,
}));
vi.mock("./connection-candidates", () => ({
	fetchNamedConnection: fixture.fetch,
}));
vi.mock("../../owner-host-session-binding", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../owner-host-session-binding")
	>()),
	bindForwardedOwnerHostSession: async (context: BaseContext) => {
		context.ownerHostSessionId = context.headers.get(
			OWNER_HOST_SESSION_HEADER,
		)!;
	},
}));

const request = {
	organizationId: "org",
	organizationSlug: "example",
	providerId: "google-gmail",
	connectionInstanceId: "secondary",
	userId: "owner",
	delegatedToolUse: { appId: "gmail", arguments: { pageSize: 5 } },
};
function context(session = "current"): BaseContext {
	return {
		authType: "service-binding",
		serviceBindingPrincipal: "mcp-edge",
		gatewayEndUserId: "owner",
		env: { SECRETS_MASTER_KEY: "local-test-key" },
		headers: new Headers({
			[OWNER_HOST_SESSION_HEADER]: session,
			"X-Tedix-Gmail-Read-Tool": "search_threads",
			"X-Tedix-Mcp-Tool-Id": "search_threads",
		}),
	} as unknown as BaseContext;
}
beforeEach(() => {
	fixture.approvals.clear();
	vi.resetAllMocks();
	fixture.tool.mockResolvedValue({
		enabled: true,
		writeCapability: "read",
		config: {
			transport: "mcp",
			mcpServerUrl: GMAIL_PRIVATE_READ_ENDPOINT,
			mcpToolName: "search_threads",
			auth: { type: "connection", connectionId: "google-gmail" },
		},
	});
	fixture.fetch.mockResolvedValue({
		id: "vault-slot",
		tokenSub: "secondary",
		accessToken: "fixture-credential",
		scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
	});
});

it("parks a private read and consumes approval only for the same mailbox, arguments and agent", async () => {
	await expect(resolvePersonalReadApproval(context(), request)).rejects.toThrow(
		/must approve this read/,
	);
	const approval = [...fixture.approvals.values()][0]!;
	await expect(resolvePersonalReadApproval(context(), request)).rejects.toThrow(
		`https://example.os.tedix.tech/work?tab=needs-you&type=approvals&approval=${approval.id}`,
	);
	expect(fixture.created).toHaveBeenCalledOnce();
	expect(fixture.created.mock.calls[0]?.[0].payload).not.toHaveProperty("args");
	expect(fixture.fetch).not.toHaveBeenCalled();
	Object.assign(approval, { status: "approved", resolvedBy: "user:owner" });
	for (const [ctx, call] of [
		[context("another-agent"), request],
		[context(), { ...request, connectionInstanceId: "default" }],
		[
			context(),
			{
				...request,
				delegatedToolUse: { appId: "gmail", arguments: { pageSize: 10 } },
			},
		],
	] as const) {
		await expect(resolvePersonalReadApproval(ctx, call)).rejects.toThrow(
			/must approve this read/,
		);
	}
	expect(fixture.fetch).not.toHaveBeenCalled();
	fixture.consume.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	await expect(
		resolvePersonalReadApproval(context(), request),
	).resolves.toMatchObject({
		selectedCredential: { scope: "user", connectionInstanceId: "secondary" },
	});
	await expect(resolvePersonalReadApproval(context(), request)).rejects.toThrow(
		/already been used/,
	);
});

it("does not create an approval request without an organization URL", async () => {
	await expect(
		resolvePersonalReadApproval(context(), {
			...request,
			organizationSlug: "",
		}),
	).resolves.toBeNull();
	expect(fixture.created).not.toHaveBeenCalled();
});

it("does not offer consent for an unowned account, a write or an unverified endpoint", async () => {
	await expect(
		resolvePersonalReadApproval(context(), {
			...request,
			connectionInstanceId: "unowned",
		}),
	).resolves.toBeNull();
	fixture.tool.mockResolvedValueOnce({
		enabled: true,
		writeCapability: "write",
	});
	await expect(
		resolvePersonalReadApproval(context(), request),
	).resolves.toBeNull();
	fixture.tool.mockResolvedValueOnce({
		enabled: true,
		writeCapability: "read",
		config: {
			transport: "mcp",
			mcpServerUrl: "https://unverified.example",
			mcpToolName: "search_threads",
		},
	});
	await expect(
		resolvePersonalReadApproval(context(), request),
	).resolves.toBeNull();
	expect(fixture.created).not.toHaveBeenCalled();
	expect(fixture.fetch).not.toHaveBeenCalled();
});
