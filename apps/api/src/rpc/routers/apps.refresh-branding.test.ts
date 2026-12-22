import { RPCHandler } from "@orpc/server/fetch";
import { expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { refreshBrandingProcedure } from "./apps-slug-branding";

const appId = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const organizationId = "org-caller";
const url = "https://api.example.test/rpc/apps/refreshBranding";
const { userContext } = bindTestContexts({ url });
const fetchRenderedContent = vi.hoisted(() => vi.fn());

vi.mock("@tedix/db/queries/app-records", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getAppById: vi.fn(async () => ({
		id: appId,
		organizationId,
		primaryDomain: "homepage.example",
	})),
}));
vi.mock("../../integrations/browser-run/client", () => ({
	fetchRenderedContent,
}));

it.each([
	{
		homepage: "unreachable",
		render: async () => {
			throw new Error(
				"Private browser diagnostic: upstream connection refused",
			);
		},
	},
	{
		homepage: "empty",
		render: async () => ({ html: "<html><body></body></html>" }),
	},
])(
	"returns a fixed 502 response for an $homepage homepage",
	async ({ render }) => {
		fetchRenderedContent.mockImplementationOnce(render);
		const handler = new RPCHandler({
			apps: { refreshBranding: refreshBrandingProcedure },
		});
		const { response } = await handler.handle(
			new Request(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: { appId } }),
			}),
			{
				prefix: "/rpc",
				context: userContext({ organizationId, permissions: ["apps:update"] }),
			},
		);
		expect(response?.status).toBe(502);
		await expect(response?.json()).resolves.toEqual({
			json: {
				defined: true,
				code: "BAD_GATEWAY",
				message: "Could not read branding from the homepage.",
			},
		});
	},
);
