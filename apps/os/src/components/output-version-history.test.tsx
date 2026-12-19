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
vi.mock("@/components/saved-output-content", () => ({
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
const content = (revision: number) => ({
	kind: "document",
	text: `Body of version ${revision}`,
	blocks: [{ type: "paragraph", text: `Body of version ${revision}` }],
});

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
	let listedVersions = versions;
	api.history.mockImplementation(async (input: { revision?: number }) =>
		input.revision
			? {
					revisions: [
						{
							...version(input.revision),
							content: content(input.revision),
						},
					],
					nextBeforeRevision: null,
					pending: [],
				}
			: { revisions: listedVersions, nextBeforeRevision: null, pending: [] },
	);
	api.get.mockResolvedValue({
		currentRevision: { ...version(3), content: content(3) },
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
	});
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const onClose = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<OutputVersionHistoryDialog
					outputId={outputId}
					title="Plan"
					onClose={onClose}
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
	return {
		click,
		invalidate,
		onClose,
		saveVersion: (revision: number) => {
			listedVersions = [version(revision), ...listedVersions];
			api.get.mockResolvedValue({
				currentRevision: { ...version(revision), content: content(revision) },
			});
		},
	};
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
		content: content(1),
		expectedRevisionId: "revision-3",
		expectedRevision: 3,
		note: "Restored version 1",
	});
	expect(view.invalidate).toHaveBeenCalledTimes(1);
});

it.each([
	{ entry: "history list", fromPreview: false, displayed: 3 },
	{ entry: "version preview", fromPreview: true, displayed: 4 },
])(
	"reloads history after a conflict when restoring from the $entry",
	async ({ fromPreview, displayed }) => {
		const view = await setup();
		if (fromPreview) {
			view.saveVersion(4);
			await view.click("View version 1");
			await until(
				() => document.querySelector("[data-version-changes]") !== null,
			);
			expect(
				document.querySelector("[data-version-changes]")?.textContent,
			).toContain("Removed by restoring: Body of version 4");
		}

		await view.click(
			fromPreview ? "Restore this version" : "Restore version 1",
		);
		view.saveVersion(5);
		api.revise.mockImplementation(async ({ expectedRevisionId }) => {
			if (expectedRevisionId !== version(5).id)
				throw Object.assign(new Error("Concurrent revision write"), {
					code: "CONFLICT",
				});
			view.saveVersion(6);
			return {};
		});

		await view.click("Restore");
		await until(() => document.querySelector("[data-confirm-error]") !== null);
		expect(api.revise).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedRevisionId: version(displayed).id,
				expectedRevision: displayed,
			}),
		);
		expect(
			document.querySelector("[data-confirm-error]")?.textContent,
		).toContain("This file changed");
		await view.click("Back to version history");
		expect(document.querySelector('[data-version="5"]')?.textContent).toContain(
			"Current",
		);
		expect(
			document.querySelector('[data-version="3"]')?.textContent,
		).not.toContain("Current");
		await view.click("Restore version 1");
		await view.click("Restore");
		await until(() => document.querySelector('[data-version="6"]') !== null);
		expect(api.revise).toHaveBeenLastCalledWith(
			expect.objectContaining({
				expectedRevisionId: version(5).id,
				expectedRevision: 5,
			}),
		);
		expect(document.querySelector('[data-version="6"]')?.textContent).toContain(
			"Current",
		);
		expect(view.onClose).not.toHaveBeenCalled();
	},
);

it("refetches a failed version read when Retry is clicked", async () => {
	const view = await setup();
	api.history.mockRejectedValueOnce(new Error("Version request failed"));

	await view.click("View version 3");
	await until(
		() =>
			document.body.textContent?.includes("Version request failed") === true,
	);
	expect(document.querySelector("[data-saved-content]")).toBeNull();

	await view.click("Retry");
	await until(() => document.querySelector("[data-saved-content]") !== null);
	expect(document.querySelector("[data-saved-content]")?.textContent).toBe(
		"Body of version 3",
	);
	expect(
		api.history.mock.calls.filter(([input]) => input.revision === 3),
	).toHaveLength(2);
});

it("shows loading and retry for the change summary while keeping the earlier version readable", async () => {
	const view = await setup();
	const request = Promise.withResolvers<never>();
	api.get.mockReturnValueOnce(request.promise);

	await view.click("View version 1");
	await until(() => document.querySelector("[data-slot=skeleton]") !== null);
	expect(document.querySelector("[data-slot=skeleton]")).not.toBeNull();

	await act(async () =>
		request.reject(new Error("Current version request failed")),
	);
	await until(
		() =>
			document.body.textContent?.includes("Changes could not be loaded") ===
			true,
	);
	expect(document.body.textContent).toContain("Changes could not be loaded");
	expect(document.querySelector("[data-saved-content]")?.textContent).toBe(
		"Body of version 1",
	);

	await view.click("Retry");
	await until(() => document.querySelector("[data-version-changes]") !== null);
	expect(
		document.querySelector("[data-version-changes]")?.textContent,
	).toContain("Restoring adds 1 and removes 1");
	expect(api.get).toHaveBeenCalledTimes(2);
	expect(
		api.history.mock.calls.filter(([input]) => input.revision === 1),
	).toHaveLength(1);
});
