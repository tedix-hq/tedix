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
	adapter: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		adapterBindings: {
			listAdaptersUsingSecret: api.usingSecret,
			listByAdapter: api.byAdapter,
		},
		appAdapters: { list: api.adapters, get: api.adapter },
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
	it("names each bound adapter once using only paginated adapter metadata", async () => {
		const first = {
			id: "44444444-4444-4444-8444-444444444444",
			name: "stripe",
			displayName: "Stripe API",
		};
		const later = {
			id: "55555555-5555-4555-8555-555555555555",
			name: "webhooks",
			displayName: "",
		};
		api.usingSecret.mockResolvedValue({
			adapterIds: [first.id, later.id, first.id],
		});
		api.adapters
			.mockResolvedValueOnce({
				data: [first],
				pagination: { limit: 1, offset: 0, total: 4, hasMore: true },
			})
			.mockResolvedValueOnce({
				data: [{ id: "unbound", name: "unbound", displayName: null }],
				pagination: { limit: 1, offset: 1, total: 4, hasMore: true },
			})
			.mockResolvedValueOnce({
				data: [later],
				pagination: { limit: 1, offset: 2, total: 4, hasMore: true },
			});
		const view = await render(
			<SecretAdapterUsage appId={APP_ID} secretId={SECRET_ID} />,
		);
		expect(api.usingSecret.mock.calls[0]?.[0]).toEqual({
			secretId: SECRET_ID,
			secretScope: "app",
		});
		await vi.waitFor(() => {
			expect(view.textContent).toBe("Used by Stripe API, webhooks");
		});
		expect(api.adapters.mock.calls.map(([input]) => input)).toEqual([
			{ appId: APP_ID, offset: 0 },
			{ appId: APP_ID, offset: 1 },
			{ appId: APP_ID, offset: 2 },
		]);
		expect(api.adapter).not.toHaveBeenCalled();
	});

	it("says when no adapter uses a secret", async () => {
		api.usingSecret.mockResolvedValue({ adapterIds: [] });
		const view = await render(
			<SecretAdapterUsage appId={APP_ID} secretId={SECRET_ID} />,
		);
		expect(view.textContent).toBe("Not used by any adapter.");
		expect(api.adapters).not.toHaveBeenCalled();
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
