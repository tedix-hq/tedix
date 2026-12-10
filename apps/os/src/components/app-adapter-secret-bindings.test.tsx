/**
 * The adapter secrets panel binds and unbinds a secret on a config path, shows
 * the server's missing-required warning, and refreshes it after each change.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	context: vi.fn(),
	byAdapter: vi.fn(),
	validate: vi.fn(),
	set: vi.fn(),
	deleteByPath: vi.fn(),
	appSecrets: vi.fn(),
	orgSecrets: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: { getContext: api.context },
		adapterBindings: {
			listByAdapter: api.byAdapter,
			validate: api.validate,
			set: api.set,
			deleteByPath: api.deleteByPath,
		},
		appSecrets: { list: api.appSecrets },
		secrets: { list: api.orgSecrets },
	},
}));

import { ADAPTER_TYPE_SPECS } from "@tedix/api-contract/schemas/adapter-bindings";
import { AdapterSecretsPanel } from "./app-adapter-secret-bindings";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const APP_ID = "11111111-1111-4111-8111-111111111111";
const ADAPTER_ID = "adp-1";
const APP_SECRET_ID = "33333333-3333-4333-8333-333333333333";
const ORG_SECRET_ID = "44444444-4444-4444-8444-444444444444";

const adapterType = Object.values(ADAPTER_TYPE_SPECS).find((spec) =>
	spec.bindings.some((slot) => slot.required),
)!;
const slot = adapterType.bindings.find((entry) => entry.required)!;

function secret(id: string, name: string) {
	return {
		id,
		name,
		hint: null,
		keyVersion: 1,
		createdBy: null,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
	};
}
const page = (data: unknown[]) => ({
	data,
	pagination: { limit: 50, offset: 0, total: data.length, hasMore: false },
});

let cleanup: (() => void) | null = null;
afterEach(() => {
	cleanup?.();
	cleanup = null;
	vi.resetAllMocks();
});

async function render(node: ReactNode) {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>{node}</QueryClientProvider>,
		);
	});
	await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
	cleanup = () => {
		act(() => root.unmount());
		container.remove();
	};
	return container;
}

function panel(canManage = true) {
	return (
		<AdapterSecretsPanel
			appId={APP_ID}
			adapterId={ADAPTER_ID}
			adapterType={adapterType.type}
			adapterLabel="Adapter"
			canManage={canManage}
		/>
	);
}

function setup(bindings: unknown[]) {
	api.context.mockResolvedValue({ organization: { id: "org-1" } });
	api.byAdapter.mockResolvedValue({ bindings });
	api.appSecrets.mockResolvedValue(page([secret(APP_SECRET_ID, "APP_KEY")]));
	api.orgSecrets.mockResolvedValue(page([secret(ORG_SECRET_ID, "ORG_KEY")]));
}

function control<T extends HTMLElement>(view: HTMLElement, label: string) {
	const found = view.querySelector<T>(`[aria-label="${label}"]`);
	if (!found) throw new Error(`${label} not rendered`);
	return found;
}

async function choose(select: HTMLSelectElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLSelectElement.prototype,
			"value",
		)?.set?.call(select, value);
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

describe("adapter secrets panel", () => {
	it("warns about a missing required binding, then binds a secret and clears the warning", async () => {
		setup([]);
		api.validate
			.mockResolvedValueOnce({
				valid: false,
				missing: [slot.configKey],
				warnings: [],
				errors: [],
			})
			.mockResolvedValue({
				valid: true,
				missing: [],
				warnings: [],
				errors: [],
			});
		api.set.mockResolvedValue({});
		const view = await render(panel());

		expect(view.textContent).toContain("Required secrets are missing");
		expect(view.textContent).toContain(
			`(${slot.configKey}) has no secret bound`,
		);
		const bind = control<HTMLButtonElement>(
			view,
			`Bind secret to ${slot.label}`,
		);
		expect(bind.disabled).toBe(true);

		await vi.waitFor(() => {
			expect(view.textContent).toContain("ORG_KEY (organization)");
		});
		await choose(
			control<HTMLSelectElement>(view, `Secret for ${slot.label}`),
			`organization:${ORG_SECRET_ID}`,
		);
		await act(async () => bind.click());
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

		expect(api.set.mock.calls[0]?.[0]).toEqual({
			adapterId: ADAPTER_ID,
			appId: APP_ID,
			configPath: slot.configKey,
			secretId: ORG_SECRET_ID,
			secretScope: "organization",
		});
		await vi.waitFor(() => {
			expect(view.textContent).toContain("All required secrets are bound.");
		});
	});

	it("unbinds a bound path by adapter and config path", async () => {
		setup([
			{
				id: "b-1",
				adapterId: ADAPTER_ID,
				appId: APP_ID,
				configPath: slot.configKey,
				secretId: APP_SECRET_ID,
				secretScope: "app",
				secretName: "APP_KEY",
			},
		]);
		api.validate.mockResolvedValue({
			valid: true,
			missing: [],
			warnings: [],
			errors: [],
		});
		api.deleteByPath.mockResolvedValue({ success: true });
		const view = await render(panel());

		expect(
			control<HTMLSelectElement>(view, `Secret for ${slot.label}`).value,
		).toBe(`app:${APP_SECRET_ID}`);
		await act(async () =>
			control<HTMLButtonElement>(
				view,
				`Unbind secret from ${slot.label}`,
			).click(),
		);
		expect(api.deleteByPath.mock.calls[0]?.[0]).toEqual({
			adapterId: ADAPTER_ID,
			configPath: slot.configKey,
		});
	});

	it("leaves every control disabled without apps write", async () => {
		setup([]);
		api.validate.mockResolvedValue({
			valid: false,
			missing: [slot.configKey],
			warnings: [],
			errors: [],
		});
		const view = await render(panel(false));
		expect(
			control<HTMLSelectElement>(view, `Secret for ${slot.label}`).disabled,
		).toBe(true);
		expect(
			control<HTMLButtonElement>(view, `Bind secret to ${slot.label}`).disabled,
		).toBe(true);
		expect(
			control<HTMLButtonElement>(view, `Unbind secret from ${slot.label}`)
				.disabled,
		).toBe(true);
	});
});
