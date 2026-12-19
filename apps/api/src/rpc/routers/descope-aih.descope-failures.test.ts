import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { descopeAihContractRouter } from "./descope-aih";

const mocks = vi.hoisted(() => ({
	createDescopeMcpServerClient: vi.fn(),
	getAppBySlug: vi.fn(),
}));

vi.mock("@tedix/auth/aih-client", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	createDescopeMcpServerClient: mocks.createDescopeMcpServerClient,
}));

vi.mock("@tedix/db/queries/apps", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getAppBySlug: mocks.getAppBySlug,
}));

function makeClient(scopes = ["apps:write", "platform:admin"]) {
	const context = {
		authType: "apikey",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "P123",
			DESCOPE_MANAGEMENT_KEY: "management-key",
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-1",
		url: new URL("https://api.tedix.test/rpc/descope-aih"),
		apiKey: { id: "key-1", scopes },
		waitUntil: () => {},
	} as unknown as BaseContext;
	return createRouterClient(descopeAihContractRouter, { context });
}

async function rejection(promise: Promise<unknown>) {
	try {
		await promise;
	} catch (error) {
		return error as { code: string; message: string };
	}
	throw new Error("expected rejection");
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.createDescopeMcpServerClient.mockRejectedValue(
		new Error("Descope 500"),
	);
});

describe("Descope helper failures surface as gateway errors", () => {
	it("createMcpClient keeps the message and reports BAD_GATEWAY", async () => {
		const error = await rejection(
			makeClient().createMcpClient({ name: "client", mcpServerId: "RS1" }),
		);
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).toBe("AIH client create failed: Descope 500");
	});

	it("issueCiMcpCredential reports BAD_GATEWAY and passes ORPCErrors through", async () => {
		const mcpServerUrl = "https://tedix-unified.mcp.tedix.dev/mcp";
		mocks.getAppBySlug.mockResolvedValue({
			id: "app-1",
			slug: "tedix-unified",
			organizationId: "org-1",
			metadata: { mcpConfig: { descopeResourceId: "RS1" } },
		});
		const error = await rejection(
			makeClient().issueCiMcpCredential({ mcpServerUrl }),
		);
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).toBe(
			"CI MCP credential issuance failed: Descope 500",
		);

		mocks.getAppBySlug.mockResolvedValue(null);
		const notFound = await rejection(
			makeClient().issueCiMcpCredential({ mcpServerUrl }),
		);
		expect(notFound.code).toBe("NOT_FOUND");
	});

	it("issueCiMcpCredential does not reveal app existence to a non-platform key", async () => {
		const client = makeClient(["apps:write"]);
		const otherOrgApp = {
			id: "app-2",
			slug: "tedix-unified",
			organizationId: "org-2",
			metadata: { mcpConfig: { descopeResourceId: "RS2" } },
		};
		const outcomes = [];
		for (const [mcpServerUrl, app] of [
			["https://missing-app.mcp.tedix.dev/mcp", null],
			[
				"https://other-org-app.mcp.tedix.dev/mcp",
				{ ...otherOrgApp, slug: "other-org-app" },
			],
			["https://tedix-unified.mcp.tedix.dev/mcp", null],
			["https://tedix-unified.mcp.tedix.dev/mcp", otherOrgApp],
		] as const) {
			mocks.getAppBySlug.mockResolvedValue(app);
			const error = await rejection(
				client.issueCiMcpCredential({ mcpServerUrl }),
			);
			outcomes.push(`${error.code}: ${error.message}`);
		}
		expect(outcomes[0]).toMatch(/^FORBIDDEN: /);
		expect(outcomes[1]).toBe(outcomes[0]);
		expect(outcomes[2]).toMatch(/^FORBIDDEN: /);
		expect(outcomes[3]).toBe(outcomes[2]);
		expect(mocks.createDescopeMcpServerClient).not.toHaveBeenCalled();
	});
});
