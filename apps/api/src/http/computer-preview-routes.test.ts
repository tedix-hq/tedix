import { Hono } from "hono";
import { expect, it, vi } from "vite-plus/test";
import { registerComputerPreviewRoutes } from "./computer-preview-routes";
import { registerCorsAndLimits } from "./cors-and-limits";

vi.mock("@tedix/auth/jwt", async (original) => ({
	...(await original<typeof import("@tedix/auth/jwt")>()),
	validateToken: vi.fn(async (token: string) =>
		token === "signed-in"
			? { sub: "owner", exp: Date.now() / 1000 + 300 }
			: null,
	),
}));
vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/organization-members", () => ({
	getMemberAccessByUserId: vi.fn(async (_db, orgId: string) =>
		orgId === "own-org" ? { status: "active", role: "owner" } : null,
	),
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: vi.fn(async () => ({ id: "tedi", slug: "tedi" })),
}));

it("exchanges a signed-in session for a preview-scoped cookie and forwards only the requested page", async () => {
	const api = "https://api.example.com";
	const isolated = "https://previews.example.net";
	const target = "own-org/tedi/lease/fc40dcfc-1124-4d8e-bc29-81500bd55c97";
	// The OS /api proxy translates its host-only product cookie to DS.
	const open = `https://api/computer-preview/open/${target}`;
	const view = `${isolated}/computer-preview/view/${target}`;
	const fetch = vi.fn(
		async (_request: Request) =>
			new Response("<title>Live preview</title>", {
				headers: {
					"Content-Type": "text/html",
					"Set-Cookie": "DS=container-cookie",
					"X-Tedix-Computer-Preview": "true",
				},
			}),
	);
	const env = {
		API_URL: api,
		UNTRUSTED_CONTENT_ORIGIN: isolated,
		SECRETS_MASTER_KEY: "test-key",
		TEDI_SERVICE: { fetch },
	} as unknown as CloudflareEnv;
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	registerCorsAndLimits(app);
	registerComputerPreviewRoutes(app);
	const request = (url: string, init?: RequestInit) =>
		app.request(url, init, env);

	expect((await request(open)).status).toBe(403);
	expect((await request(`${view}/`)).status).toBe(403);
	const signedIn = { headers: { Cookie: "DS=signed-in" } };
	expect(
		(await request(open.replace("own-org", "other-org"), signedIn)).status,
	).toBe(403);
	expect(fetch).not.toHaveBeenCalled();

	const entry = await request(open, signedIn);
	const html = await entry.text();
	expect(entry.status).toBe(200);
	expect(html).toContain(`action="${view}"`);
	const grant = html.match(/name="grant" value="([^"]+)"/)?.[1];
	expect(grant).toBeDefined();
	const exchange = await request(view, {
		method: "POST",
		body: new URLSearchParams({ grant: grant! }),
	});
	expect(exchange.status).toBe(303);
	expect(exchange.headers.get("Location")).toBe(`${view}/`);
	const cookie = exchange.headers.get("Set-Cookie")?.split(";")[0];
	expect(cookie).toMatch(/^__Secure-tedix-preview=/);
	const previewSession = { headers: { Cookie: `${cookie}; DS=signed-in` } };
	expect(
		(
			await request(
				`${view.replace("/lease/", "/another-lease/")}/`,
				previewSession,
			)
		).status,
	).toBe(403);
	expect(
		(await request(`${view.replace(isolated, api)}/`, previewSession)).status,
	).toBe(404);
	expect(fetch).not.toHaveBeenCalled();

	const page = await request(`${view}/index.html?color=blue`, previewSession);
	expect(page.status).toBe(200);
	expect(await page.text()).toBe("<title>Live preview</title>");
	expect(page.headers.get("Set-Cookie")).toBeNull();
	expect(page.headers.get("Content-Security-Policy")).toContain(
		"sandbox allow-same-origin; default-src 'none'",
	);
	const forwarded = fetch.mock.calls[0]![0];
	expect(forwarded.headers.get("Cookie")).toBeNull();
	expect(await forwarded.json()).toMatchObject({
		leaseId: "lease",
		path: "/index.html?color=blue",
		method: "GET",
	});
});
