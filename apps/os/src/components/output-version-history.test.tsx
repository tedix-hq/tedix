import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
	history: vi.fn(),
	get: vi.fn(),
	revise: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			outputs: { history: api.history, get: api.get, revise: api.revise },
			gadgets: {},
			workspaces: {},
		},
	},
}));
vi.mock("@/components/output-content", () => ({
	SavedOutputContentView: ({ content }: { content: { text: string } }) => (
		<div data-saved-content>{content.text}</div>
	),
}));

import { OutputVersionHistoryDialog } from "./output-version-history";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const outputId = "22222222-2222-4222-8222-222222222222";
const version = (revision: number) => ({
	id: `revision-${revision}`,
	outputId,
	revision,
	note: null,
	createdByKind: "user",
	createdById: "user-1",
	createdAt: "2026-11-17T10:00:00.000Z",
});
const versions = [version(3), version(2), version(1)];

afterEach(() => {
	document.body.replaceChildren();
	vi.clearAllMocks();
});

const settle = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

async function until(ready: () => boolean) {
	for (let turn = 0; turn < 200 && !ready(); turn++) await settle();
}

async function setup() {
	api.history.mockImplementation(async (input: { revision?: number }) =>
		input.revision
			? {
					revisions: [
						{
							...version(input.revision),
							content: { text: `Body of version ${input.revision}` },
						},
					],
					nextBeforeRevision: null,
					pending: [],
				}
			: { revisions: versions, nextBeforeRevision: null, pending: [] },
	);
	api.get.mockResolvedValue({ currentRevision: { id: "revision-3" } });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const invalidate = vi
		.spyOn(client, "invalidateQueries")
		.mockResolvedValue(undefined);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<OutputVersionHistoryDialog
					outputId={outputId}
					title="Plan"
					onClose={() => {}}
				/>
			</QueryClientProvider>,
		),
	);
	await until(() => document.querySelector("[data-version]") !== null);
	const click = async (label: string) => {
		const button = [
			...document.querySelectorAll<HTMLButtonElement>("button"),
		].find(
			(node) =>
				node.getAttribute("aria-label") === label ||
				node.textContent?.trim() === label,
		);
		expect(button, label).toBeDefined();
		await act(async () => button!.click());
		await settle();
	};
	return { click, invalidate };
}

it("restores a version as a new version after a confirmation", async () => {
	api.revise.mockResolvedValue({});
	const view = await setup();
	await view.click("Restore version 1");
	expect(api.revise).not.toHaveBeenCalled();
	await view.click("Restore");
	await until(() => view.invalidate.mock.calls.length > 0);
	expect(api.revise).toHaveBeenCalledWith({
		outputId,
		content: { text: "Body of version 1" },
		expectedRevisionId: "revision-3",
		note: "Restored version 1",
	});
	expect(view.invalidate).toHaveBeenCalledTimes(1);
});
