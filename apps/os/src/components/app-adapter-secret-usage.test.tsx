/**
 * The secret ↔ adapter usage lines read the adapter-bindings endpoints and
 * show names and config paths, including the empty states.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	usingSecret: vi.fn(),
	byAdapter: vi.fn(),
	adapters: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		adapterBindings: {
			listAdaptersUsingSecret: api.usingSecret,
			listByAdapter: api.byAdapter,
		},
		appAdapters: { list: api.adapters },
	},
}));

import {
	AdapterBoundSecrets,
	SecretAdapterUsage,
} from "./app-adapter-secret-usage";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const APP_ID = "11111111-1111-4111-8111-111111111111";
const SECRET_ID = "33333333-3333-4333-8333-333333333333";

let cleanup: (() => void) | null = null;
afterEach(() => {
	cleanup?.();
	cleanup = null;
	vi.clearAllMocks();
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

describe("secret and adapter usage", () => {
	it("names the adapters that bind an app secret", async () => {
		api.usingSecret.mockResolvedValue({ adapterIds: ["adp-1", "adp-gone"] });
		api.adapters.mockResolvedValue({
			data: [{ id: "adp-1", name: "stripe", displayName: "Stripe API" }],
		});
		const view = await render(
			<SecretAdapterUsage appId={APP_ID} secretId={SECRET_ID} />,
		);
		expect(api.usingSecret.mock.calls[0]?.[0]).toEqual({
			secretId: SECRET_ID,
			secretScope: "app",
		});
		expect(view.textContent).toBe("Used by Stripe API, adp-gone");
	});

	it("says when no adapter uses a secret", async () => {
		api.usingSecret.mockResolvedValue({ adapterIds: [] });
		api.adapters.mockResolvedValue({ data: [] });
		const view = await render(
			<SecretAdapterUsage appId={APP_ID} secretId={SECRET_ID} />,
		);
		expect(view.textContent).toBe("Not used by any adapter.");
	});

	it("lists an adapter's bound secrets by path and name, or none", async () => {
		api.byAdapter.mockResolvedValue({
			bindings: [
				{
					id: "b-1",
					configPath: "auth.apiKey",
					secretName: "STRIPE_KEY",
					secretScope: "app",
				},
				{
					id: "b-2",
					configPath: "auth.webhook",
					secretName: "SHARED_HOOK",
					secretScope: "organization",
				},
			],
		});
		const view = await render(<AdapterBoundSecrets adapterId="adp-1" />);
		expect(api.byAdapter.mock.calls[0]?.[0]).toEqual({ adapterId: "adp-1" });
		expect(
			[...view.querySelectorAll("li")].map((item) => item.textContent),
		).toEqual([
			"auth.apiKey ← STRIPE_KEY",
			"auth.webhook ← SHARED_HOOK (organization)",
		]);
		cleanup?.();

		api.byAdapter.mockResolvedValue({ bindings: [] });
		const empty = await render(<AdapterBoundSecrets adapterId="adp-2" />);
		expect(empty.textContent).toBe("No secrets bound.");
	});
});
