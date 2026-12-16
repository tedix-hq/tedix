import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ArchiveSkillsDialog } from "./archive-selected-skills";

const api = vi.hoisted(() => ({ detail: vi.fn() }));

vi.mock("@/lib/api", () => ({ osApi: { skills: { archiveMany: vi.fn() } } }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { skills: () => ["skills"] },
}));
vi.mock("@/lib/query-options/skills", () => ({
	skillDetailQueryOptions: (id: string) => ({
		queryKey: ["skills", "detail", id],
		queryFn: () => api.detail(id),
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("holds the count while checking and retries only the failed checks", async () => {
	let release: (value: unknown) => void = () => {};
	api.detail.mockImplementation((id: string) =>
		id === "a"
			? Promise.resolve({ usedBy: [] })
			: id === "b"
				? new Promise((resolve) => {
						release = resolve;
					})
				: Promise.reject(new Error("down")),
	);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ArchiveSkillsDialog
						selected={
							new Map([
								["a", "Alpha"],
								["b", "Bravo"],
								["c", "Charlie"],
							])
						}
						open
						onOpenChange={() => {}}
					/>
				</QueryClientProvider>,
			);
		});
		const text = () => document.body.textContent ?? "";
		expect(text()).toContain("Archive skills?");
		expect(text()).not.toContain("Archive 0");
		expect(text()).not.toContain("Checking what uses them");

		await act(async () => release({ usedBy: [] }));
		await vi.waitFor(() => expect(text()).toContain("Couldn’t check every"));
		expect(text()).not.toContain("Close this and try again");
		const callsBefore = api.detail.mock.calls.length;

		api.detail.mockImplementation(() => Promise.resolve({ usedBy: [] }));
		const retry = [...document.body.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		await act(async () => retry?.click());
		await vi.waitFor(() => expect(text()).toContain("Archive 3 skills?"));
		expect(api.detail.mock.calls.slice(callsBefore)).toEqual([["c"]]);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
