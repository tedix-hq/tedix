import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { callApiRpc } from "../lib/rpc";
import { resolveEmbeddedHostDelegation } from "./embedded-host-delegation";
import type { ToolExecutionContext } from "./handler";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
vi.mock("../lib/rpc", () => ({ callApiRpc: vi.fn() }));
const config = {
	baseUrl: "https://provider.example/api",
	auth: { type: "connection", connectionId: "aggregate-connection" },
	_sourceAppId: "source-app",
} as unknown as ToolConfig;
function context(): ToolExecutionContext<ToolConfig> {
	return {
		env: { API_SERVICE: {} } as CloudflareEnv,
		appId: "gateway",
		appCapabilities: {},
		requestId: "request",
		app: { id: "gateway", slug: "gateway", name: "Gateway", domain: null },
		config,
		toolId: "acme_staging__orders_detail",
		callable: "acme_staging.orders_detail",
		callerIdentity: {
			authType: "tedi",
			tediId: "worker",
			organizationId: "customer",
		},
		requestMeta: { "tedix/embedded-session": "browser-token" },
	} as ToolExecutionContext<ToolConfig>;
}
const accepted = () => ({
	data: {
		token: "provider-assertion",
		providerOrganizationId: "provider",
		connectionProviderId: "source-connection",
		connectionScopes: ["orders:read"],
		authHeader: "Authorization",
		authTemplate: "{token}",
		audience: "https://provider.example",
		expiresAt: Date.now() / 1000 + 60,
	},
	status: 200,
});
const DENIED = "Embedded host delegation denied";
describe("embedded host delegation", () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	beforeEach(() => {
		vi.mocked(callApiRpc).mockReset();
		warn.mockClear();
	});
	async function expectDenied(
		ctx: ToolExecutionContext<ToolConfig>,
		cfg: ToolConfig,
		reason: string,
	) {
		await expect(resolveEmbeddedHostDelegation(ctx, cfg)).rejects.toThrow(
			new RegExp(`^${DENIED}$`),
		);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[1]).toMatchObject({ reason });
	}

	it("logs caller_context when the caller is not a tedi or service", async () => {
		const ctx = context();
		ctx.callerIdentity = { ...ctx.callerIdentity, authType: "user" } as never;
		await expectDenied(ctx, config, "caller_context");
		expect(callApiRpc).not.toHaveBeenCalled();
	});

	it("logs config_invalid when the tool has no connection auth", async () => {
		await expectDenied(
			context(),
			{ ...config, auth: { type: "none" } } as unknown as ToolConfig,
			"config_invalid",
		);
	});

	it("denies an invalid baseUrl instead of throwing a TypeError", async () => {
		await expectDenied(
			context(),
			{ ...config, baseUrl: "not a url" } as ToolConfig,
			"base_url_invalid",
		);
	});

	it("logs audience_not_https for a plain HTTP audience", async () => {
		await expectDenied(
			context(),
			{ ...config, baseUrl: "http://provider.example/api" } as ToolConfig,
			"audience_not_https",
		);
		expect(callApiRpc).not.toHaveBeenCalled();
	});

	it("logs resolve_status_<n> for a non-200 API reply", async () => {
		vi.mocked(callApiRpc).mockResolvedValue({ status: 403, data: {} });
		await expectDenied(context(), config, "resolve_status_403");
	});

	it("logs malformed_grant for an expired grant", async () => {
		vi.mocked(callApiRpc).mockResolvedValue({
			...accepted(),
			data: { ...accepted().data, expiresAt: 1 },
		});
		await expectDenied(context(), config, "malformed_grant");
	});

	it("logs malformed_grant for a wrong audience", async () => {
		vi.mocked(callApiRpc).mockResolvedValue({
			...accepted(),
			data: { ...accepted().data, audience: "https://other.example" },
		});
		await expectDenied(context(), config, "malformed_grant");
	});

	it("never logs the browser token or provider assertion", async () => {
		vi.mocked(callApiRpc).mockResolvedValue({ status: 500, data: {} });
		await expectDenied(context(), config, "resolve_status_500");
		expect(JSON.stringify(warn.mock.calls)).not.toContain("browser-token");
	});

	it("returns the grant when the resolution is valid", async () => {
		vi.mocked(callApiRpc).mockResolvedValue(accepted());
		await expect(
			resolveEmbeddedHostDelegation(context(), config),
		).resolves.toMatchObject({ audience: "https://provider.example" });
		expect(warn).not.toHaveBeenCalled();
	});
});
