import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { memoryEntities: { listEntities: api.list } },
}));

import { MemoryEntityList } from "./memory-entity-list";

const entity = (n: number, entityType = "person") => ({
	id: `00000000-0000-4000-8000-00000000000${n}`,
	displayName: `Entity ${n}`,
	entityType,
	status: "active",
});

async function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		createRoot(host).render(
			<QueryClientProvider client={client}>
				<MemoryEntityList />
			</QueryClientProvider>,
		);
	});
	return host;
}

afterEach(() => {
	document.body.innerHTML = "";
	vi.clearAllMocks();
});

describe("MemoryEntityList", () => {
	it("lists entities and loads the next page from the cursor", async () => {
		api.list
			.mockResolvedValueOnce({ entities: [entity(1)], nextCursor: "c1" })
			.mockResolvedValueOnce({ entities: [entity(2)], nextCursor: null });
		const host = await mount();
		await vi.waitFor(() => expect(host.textContent).toContain("Entity 1"));
		expect(api.list.mock.calls[0]![0]).toEqual({ limit: 25 });
		const more = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Show more",
		)!;
		await act(async () => more.click());
		await vi.waitFor(() => expect(host.textContent).toContain("Entity 2"));
		expect(api.list.mock.calls[1]![0]).toEqual({ limit: 25, cursor: "c1" });
		expect(host.textContent).toContain("Entity 1");
		expect(host.textContent).not.toContain("Show more");
	});

	it("explains an empty organization", async () => {
		api.list.mockResolvedValue({ entities: [], nextCursor: null });
		const host = await mount();
		await vi.waitFor(() =>
			expect(host.textContent).toContain("No entities to show"),
		);
		expect(host.textContent).toContain("appear here once agents or admins");
	});

	it("sends the chosen type and says when nothing matches", async () => {
		api.list.mockResolvedValueOnce({ entities: [entity(1)], nextCursor: null });
		const host = await mount();
		await vi.waitFor(() => expect(host.textContent).toContain("Entity 1"));
		api.list.mockResolvedValue({ entities: [], nextCursor: null });
		const trigger = host.querySelector<HTMLElement>(
			'[aria-label="Entity type"]',
		)!;
		await act(async () => {
			trigger.dispatchEvent(
				new MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		await vi.waitFor(() =>
			expect(document.querySelector('[role="option"]')).not.toBeNull(),
		);
		const option = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((o) => o.textContent === "tool")!;
		await act(async () => option.click());
		await vi.waitFor(() =>
			expect(api.list.mock.lastCall![0]).toEqual({
				limit: 25,
				entityType: "tool",
			}),
		);
		await vi.waitFor(() =>
			expect(host.textContent).toContain("No entities match these filters"),
		);
	});
});
