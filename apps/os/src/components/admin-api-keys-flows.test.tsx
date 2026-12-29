/**
 * Creation and rotation carry the stepped-up token as a mutation argument
 * through the direct-to-API client (the OS `/api` proxy strips
 * Authorization), and the step-up intent that survives a redirect carries
 * no secret.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { StepUpOptions } from "@/lib/step-up-auth-types";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
	calls: [] as Array<{ client: string; path: string; input: unknown }>,
	resumeChallenge: undefined as StepUpOptions | undefined,
	challenges: [] as Array<
		Pick<StepUpOptions, "tenantId" | "intentKey"> & { intent: unknown }
	>,
	buildWebMcpTools: undefined as (() => WebMcpToolDef[]) | undefined,
	createResume: null as unknown,
}));
vi.mock("@/lib/api", () => {
	const client = (label: string, path: string[]): unknown =>
		new Proxy(
			(input: unknown) => {
				const key = path.join(".");
				h.calls.push({ client: label, path: key, input });
				if (key.endsWith("createApiKey") || key.endsWith("rotateApiKey"))
					return Promise.resolve({
						rawKey: "sk_live_raw",
						apiKey: { name: "CI" },
					});
				return Promise.resolve({ data: [], pagination: { total: 0 } });
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client(label, [...path, name]) : undefined,
			},
		);
	return {
		osApi: client("proxy", []),
		getAuthenticatedOsApi: (token: string) => client(`direct:${token}`, []),
	};
});
vi.mock("@/lib/step-up-auth", () => ({
	useStepUpAuth: (options: StepUpOptions) => {
		if (options.autoResume) h.resumeChallenge = options;
		return {
			requireStepUp: (run: (token: string) => void, intent?: unknown) => {
				const { tenantId, intentKey } = options;
				h.challenges.push({ tenantId, intentKey, intent });
				run("su-token");
			},
			StepUpDialog: () => null,
		};
	},
}));
vi.mock("@/lib/step-up-resume", () => ({
	useStepUpResume: (options: {
		key: string;
		parse: (payload: unknown) => unknown;
	}) => ({
		intent:
			options.key === "admin-api-keys:create" && h.createResume
				? options.parse(h.createResume)
				: null,
		failure: null,
	}),
}));
vi.mock("@/lib/webmcp/use-webmcp-tools", () => ({
	useWebMcpTools: (_namespace: string, build: () => WebMcpToolDef[]) => {
		h.buildWebMcpTools = build;
	},
}));

const { AdminApiKeysPage } = await import("./admin-api-keys-page");
const q = await import("@/lib/query-options/admin");

const ORG = "org-1";
const TENANT = "descope-tenant-1";
const KEY = {
	id: "key-1",
	name: "CI",
	keyPrefix: "sk_live_ab",
	status: "active",
	environment: "live",
	scopes: ["apps:read"],
	createdAt: "2026-08-01T00:00:00.000Z",
	lastUsedAt: null,
	expiresAt: null,
};

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	h.calls.length = 0;
	h.resumeChallenge = undefined;
	h.challenges.length = 0;
	h.buildWebMcpTools = undefined;
	h.createResume = null;
	document.body.replaceChildren();
});

async function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(q.operationalContextQueryOptions().queryKey, {
		organization: { id: ORG, descopeTenantId: TENANT },
		authority: { role: "owner", permissions: [] },
	} as never);
	client.setQueryData(
		q.apiKeyListQueryOptions({
			organizationId: ORG,
			limit: q.API_KEYS_PAGE_SIZE,
			offset: 0,
		}).queryKey,
		{
			data: [KEY],
			pagination: {
				total: 1,
				limit: q.API_KEYS_PAGE_SIZE,
				offset: 0,
			},
		} as never,
	);
	const rootRoute = createRootRoute();
	const router = createRouter({
		routeTree: rootRoute.addChildren([
			createRoute({
				getParentRoute: () => rootRoute,
				path: "/admin/api-keys",
				component: () => (
					<AdminApiKeysPage
						page={1}
						onPageChange={() => {}}
						onFilterChange={() => {}}
					/>
				),
			}),
			createRoute({
				getParentRoute: () => rootRoute,
				path: "/account/settings/$section",
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/admin/api-keys"] }),
	});
	await router.load();
	const host = document.createElement("div");
	document.body.append(host);
	const mountedRoot = createRoot(host);
	root = mountedRoot;
	await act(async () =>
		mountedRoot.render(
			<QueryClientProvider client={client}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		),
	);
	const type = async (dialog: HTMLElement, field: string, value: string) => {
		const input = dialog.querySelector<HTMLInputElement>(
			`input[name="${field}"]`,
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	const click = async (control: string | HTMLElement | null | undefined) => {
		const element =
			typeof control === "string"
				? [...document.querySelectorAll("button")].find(
						(candidate) => candidate.textContent?.trim() === control,
					)
				: control;
		if (!element) throw new Error(`Missing control: ${control}`);
		await act(async () => {
			element.click();
			for (let tick = 0; tick < 5; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
	};
	return { host, click, type };
}

async function openMenu(page: Awaited<ReturnType<typeof mount>>, item: string) {
	const trigger = page.host.querySelector<HTMLElement>(
		'[aria-label="API key actions for CI"]',
	)!;
	await act(async () => {
		trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		trigger.click();
	});
	const entry = [
		...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
	].find((candidate) => candidate.textContent?.trim() === item);
	await page.click(entry);
}

describe("API key creation", () => {
	it("validates the draft, reviews the summary, and hides the issued key until revealed", async () => {
		const page = await mount();
		await page.click("Create key");
		const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
		await page.type(dialog, "name", "  CI  ");
		await page.type(dialog, "description", "   ");
		await page.type(dialog, "rotationScheduleDays", "1.5");
		await page.click("Continue to summary");
		expect(
			dialog.querySelector('input[name="rotationScheduleDays"]'),
		).not.toBeNull();
		await page.type(dialog, "rotationScheduleDays", "30");
		await page.click("Continue to summary");
		expect(h.calls).toHaveLength(0);
		await page.click("Create token");
		expect(h.calls).toMatchObject([
			{
				path: "organizations.createApiKey",
				client: "direct:su-token",
				input: {
					organizationId: ORG,
					name: "CI",
					description: undefined,
					environment: "test",
					rotationScheduleDays: 30,
					scopes: expect.any(Array),
				},
			},
		]);
		expect(h.calls[0]!.input).not.toHaveProperty(
			"scopes",
			expect.arrayContaining(["*"]),
		);
		expect(h.challenges).toMatchObject([
			{ tenantId: TENANT, intentKey: "admin-api-keys:create" },
		]);
		expect(JSON.stringify(h.challenges[0]!.intent)).not.toMatch(
			/su-token|rawKey|secret/,
		);
		expect(document.body.textContent).not.toContain("sk_live_raw");
		await page.click(
			document.querySelector<HTMLButtonElement>(
				'button[aria-label="Reveal value"]',
			),
		);
		expect(document.body.textContent).toContain("sk_live_raw");
	});

	it("creates a resumed key with the expiry, IP allowlist and rotation entered before step-up", async () => {
		const draft = {
			name: "CI",
			environment: "live",
			scopes: ["apps:read"],
			expiresAt: "2027-03-31T23:59:59.999Z",
			ipAllowlist: ["192.0.2.10/32"],
			rotationScheduleDays: 90,
		};
		h.createResume = draft;
		await mount();
		await act(async () => {
			h.resumeChallenge?.onResume?.("su-token");
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(h.calls).toMatchObject([
			{
				path: "organizations.createApiKey",
				client: "direct:su-token",
				input: { organizationId: ORG, ...draft },
			},
		]);
	});
});

describe("API key row actions", () => {
	it.each([
		{
			action: "Rotate",
			path: "rotateApiKey",
			client: "direct:su-token",
			challenges: [
				{
					tenantId: TENANT,
					intentKey: "admin-api-keys:rotate",
					intent: { keyId: KEY.id, name: KEY.name },
				},
			],
		},
		{ action: "Revoke", path: "revokeApiKey", client: "proxy", challenges: [] },
	])(
		"$action waits for confirmation and targets the selected key",
		async ({ action, path, client, challenges }) => {
			const page = await mount();
			await openMenu(page, action);
			const confirmation = document.body.querySelector('[role="alertdialog"]');
			expect(confirmation).not.toBeNull();
			expect(h.calls).toHaveLength(0);
			await page.click(
				[...confirmation!.querySelectorAll("button")].find(
					(button) => button.textContent?.trim() === `${action} key`,
				),
			);
			expect(h.calls).toEqual([
				{
					path: `organizations.${path}`,
					client,
					input: { organizationId: ORG, keyId: KEY.id },
				},
			]);
			expect(h.challenges).toEqual(challenges);
		},
	);
});

describe("API key browser preparation", () => {
	it("opens a prefilled draft for human review and refuses a second while busy", async () => {
		await mount();
		const prepare = h.buildWebMcpTools!().find(
			(tool) => tool.name === "prepare_create_api_key",
		)!;
		const draft = {
			name: "Browser drafted",
			environment: "test",
			scopes: ["apps:read"],
		};
		await act(async () => {
			await prepare.execute(draft);
			expect(
				(await prepare.execute({ ...draft, name: "Replacement" })).isError,
			).toBe(true);
		});
		const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
		expect(
			dialog.querySelector<HTMLInputElement>('input[name="name"]')?.value,
		).toBe("Browser drafted");
		expect(h.calls).toHaveLength(0);
	});
});
