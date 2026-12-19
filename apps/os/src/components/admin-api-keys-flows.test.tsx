/**
 * Creation and rotation carry the stepped-up token as a mutation argument
 * through the direct-to-API client (the OS `/api` proxy strips
 * Authorization), and the step-up intent that survives a redirect carries
 * no secret.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
	calls: [] as Array<{ client: string; path: string; input: unknown }>,
	stepUpHooks: [] as Array<Record<string, unknown>>,
	stepUpIntents: [] as unknown[],
	webMcpFactories: [] as Array<() => unknown>,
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
	useStepUpAuth: (options: Record<string, unknown>) => {
		h.stepUpHooks.push(options);
		return {
			requireStepUp: (run: (token: string) => void, intent?: unknown) => {
				h.stepUpIntents.push(intent);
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
	useWebMcpTools: (_namespace: string, factory: () => unknown) => {
		h.webMcpFactories.push(factory);
	},
}));

const { AdminApiKeysPage } = await import("./admin-api-keys-page");
const {
	CREATE_API_KEY_STEP_UP_INTENT,
	DEFAULT_KEY_SCOPES,
	ROTATE_API_KEY_STEP_UP_INTENT,
} = await import("./admin-api-keys-model");
const q = await import("@/lib/query-options/admin");

const ORG = "org-1";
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

const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const unmount of unmounts.splice(0)) act(() => unmount());
	h.calls.length = 0;
	h.stepUpHooks.length = 0;
	h.stepUpIntents.length = 0;
	h.webMcpFactories.length = 0;
	h.createResume = null;
	document.body.replaceChildren();
});

async function mount() {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				enabled: false,
				retry: false,
				staleTime: Number.POSITIVE_INFINITY,
			},
			mutations: { retry: false },
		},
	});
	client.setQueryData(q.operationalContextQueryOptions().queryKey, {
		organization: { id: ORG, descopeTenantId: "descope-tenant-1" },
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
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	unmounts.push(() => root.unmount());
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<AdminApiKeysPage
					page={1}
					onPageChange={() => {}}
					onFilterChange={() => {}}
				/>
			</QueryClientProvider>,
		),
	);
	const button = (text: string) =>
		[...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
			(candidate) => candidate.textContent?.trim() === text,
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
	const click = async (element: HTMLElement | undefined) => {
		if (!element) throw new Error("missing control");
		await act(async () => {
			element.click();
			for (let tick = 0; tick < 5; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
	};
	return { host, button, click, type };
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
	it("reviews the summary, then issues the key through step-up on the direct client", async () => {
		const page = await mount();
		await page.click(page.button("Create key"));
		const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
		const name = dialog.querySelector<HTMLInputElement>('input[name="name"]')!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(name, "CI");
			name.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await page.click(page.button("Continue to summary"));
		expect(dialog.textContent).toContain("Environment: Test");
		expect(dialog.textContent).not.toContain("Environment: test");
		await page.click(page.button("Create token"));

		const created = h.calls.find(
			(call) => call.path === "organizations.createApiKey",
		)!;
		expect(created.client).toBe("direct:su-token");
		const input = created.input as Record<string, unknown>;
		expect(input.organizationId).toBe(ORG);
		expect(input.scopes).toEqual([...DEFAULT_KEY_SCOPES]);
		expect(input.scopes).not.toContain("*");
		expect(JSON.stringify(h.stepUpIntents)).not.toMatch(
			/su-token|rawKey|secret/,
		);
		expect(document.body.textContent).not.toContain("sk_live_raw");
		const reveal = document.querySelector<HTMLButtonElement>(
			'button[aria-label="Reveal value"]',
		)!;
		await page.click(reveal);
		expect(document.body.textContent).toContain("sk_live_raw");
	});

	it("trims padded fields and refuses fractional rotation days", async () => {
		const page = await mount();
		await page.click(page.button("Create key"));
		const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
		await page.type(dialog, "name", "  CI  ");
		await page.type(dialog, "description", "   ");
		await page.type(dialog, "rotationScheduleDays", "1.5");
		await page.click(page.button("Continue to summary"));
		expect(dialog.textContent).toContain(
			"Use a whole number of days, at least 1.",
		);
		await page.type(dialog, "rotationScheduleDays", "30");
		await page.click(page.button("Continue to summary"));
		await page.click(page.button("Create token"));
		const input = h.calls.find(
			(call) => call.path === "organizations.createApiKey",
		)!.input as Record<string, unknown>;
		expect(input).toMatchObject({ name: "CI", rotationScheduleDays: 30 });
		expect(input.description).toBeUndefined();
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
		const hook = h.stepUpHooks.findLast(
			(candidate) => candidate.intentKey === CREATE_API_KEY_STEP_UP_INTENT,
		)!;
		expect(hook.autoResume).toBe(true);
		await act(async () => {
			(hook.onResume as (token: string) => void)("su-token");
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const created = h.calls.find(
			(call) => call.path === "organizations.createApiKey",
		)!;
		expect(created.client).toBe("direct:su-token");
		expect(created.input).toMatchObject({ organizationId: ORG, ...draft });
	});
});

describe("API key rotation", () => {
	it("rotates only after step-up, with the token as a direct-client argument", async () => {
		const page = await mount();
		await openMenu(page, "Rotate");
		expect(document.body.textContent).toContain("Rotate CI?");
		await page.click(page.button("Rotate key"));
		const rotated = h.calls.find(
			(call) => call.path === "organizations.rotateApiKey",
		)!;
		expect(rotated.client).toBe("direct:su-token");
		expect(rotated.input).toEqual({ organizationId: ORG, keyId: "key-1" });
		// Only the rotation target crosses the step-up round trip.
		expect(h.stepUpIntents).toContainEqual({ keyId: "key-1", name: "CI" });
	});

	it("binds both key challenges to the organization's Descope tenant", async () => {
		const page = await mount();
		await page.click(page.button("Create key"));
		const hooks = h.stepUpHooks.filter((hook) =>
			[CREATE_API_KEY_STEP_UP_INTENT, ROTATE_API_KEY_STEP_UP_INTENT].includes(
				hook.intentKey as string,
			),
		);
		expect(new Set(hooks.map((hook) => hook.intentKey))).toEqual(
			new Set([CREATE_API_KEY_STEP_UP_INTENT, ROTATE_API_KEY_STEP_UP_INTENT]),
		);
		for (const hook of hooks) expect(hook.tenantId).toBe("descope-tenant-1");
	});
});

describe("API key browser preparation", () => {
	it("opens a prefilled draft for human review and refuses a second while busy", async () => {
		await mount();
		const tools = h.webMcpFactories.at(-1)!() as Array<{
			name: string;
			execute: (args: unknown) => Promise<{ isError?: boolean }>;
		}>;
		const prepare = tools.find(
			(tool) => tool.name === "prepare_create_api_key",
		)!;
		const draft = {
			name: "Browser drafted",
			environment: "test",
			scopes: ["apps:read"],
		};
		let result: { isError?: boolean } | undefined;
		await act(async () => {
			result = await prepare.execute(draft);
		});
		expect(result?.isError).not.toBe(true);
		const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
		expect(
			dialog.querySelector<HTMLInputElement>('input[name="name"]')?.value,
		).toBe("Browser drafted");
		// Preparation never issues a credential.
		expect(
			h.calls.some((call) => call.path === "organizations.createApiKey"),
		).toBe(false);
		await act(async () => {
			result = await prepare.execute(draft);
		});
		expect(result?.isError).toBe(true);
	});
});
