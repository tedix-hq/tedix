import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DocumentContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputContentPatch } from "@tedix/api-contract/schemas/os-output-patch";
import {
	blocksFromRichText,
	richTextFromBlocks,
} from "@tedix/api-contract/utils/os-document";
import { applyOutputPatch } from "@tedix/api-contract/utils/output-patch";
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
	patch: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			outputs: api,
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
	createdAt: `2026-11-17T0${revision}:00:00.000Z`,
});
const versions = [version(3), version(2), version(1)];
function documentBody(
	...paragraphs: string[]
): DocumentContent & { text: string } {
	const blocks = paragraphs.map((text) => ({
		type: "paragraph" as const,
		text,
	}));
	return {
		kind: "document",
		text: paragraphs.join("\n"),
		blocks,
		richText: richTextFromBlocks(blocks),
	};
}

const content = (revision: number) =>
	documentBody(`Body of version ${revision}`);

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

async function setup(body = content, listedVersions = versions) {
	api.history.mockImplementation(async (input: { revision?: number }) =>
		input.revision
			? {
					revisions: [
						{
							...version(input.revision),
							content: body(input.revision),
						},
					],
					nextBeforeRevision: null,
					pending: [],
				}
			: { revisions: listedVersions, nextBeforeRevision: null, pending: [] },
	);
	api.get.mockResolvedValue({
		currentRevision: { ...version(3), content: body(3) },
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
	});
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
	const findButton = (label: string) =>
		[...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(node) =>
				node.getAttribute("aria-label") === label ||
				node.textContent?.trim() === label,
		);
	const click = async (label: string) => {
		const button = findButton(label);
		expect(button, label).toBeDefined();
		await act(async () => button!.click());
		await settle();
	};
	return {
		click,
		findButton,
		onClose,
		saveVersion: (revision: number) => {
			listedVersions = [version(revision), ...listedVersions];
			api.get.mockResolvedValue({
				currentRevision: { ...version(revision), content: body(revision) },
			});
		},
	};
}

it("shows the current version without expanding nearby autosaves", async () => {
	const view = await setup(
		content,
		versions.map((row) => ({
			...row,
			createdAt: `2026-11-17T03:0${row.revision}:00.000Z`,
		})),
	);

	expect(view.findButton("View version 3")).toBeDefined();
	expect(view.findButton("View version 2")).toBeUndefined();
	const group = [...document.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("A person · 2 versions"),
	);
	expect(group?.getAttribute("aria-expanded")).toBe("false");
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
				document.querySelector("[data-version-changes] del")?.textContent,
			).toBe("4");
		}

		await view.click(
			fromPreview ? "Restore this version" : "Restore version 1",
		);
		expect(api.revise).not.toHaveBeenCalled();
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
		expect(view.findButton("Restore")?.disabled).toBe(true);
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
				outputId,
				content: content(1),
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

it("keeps nearby blocks visible and lets people unfold distant unchanged blocks", async () => {
	const context = ["First block", "Second block", "Neighboring block"];
	const view = await setup((revision) =>
		documentBody(...context, revision === 1 ? "Ship Monday." : "Ship Tuesday."),
	);

	await view.click("View version 1");
	await until(() => !!view.findButton("Show 2 unchanged blocks"));
	const comparison = document.querySelector("[data-version-changes]");
	expect(comparison?.textContent).toContain("Neighboring block");
	expect(comparison?.textContent).not.toContain("First block");
	await view.click("Show 2 unchanged blocks");
	expect(comparison?.textContent).toContain("First block");
	expect(view.findButton("Restore this part (1 of 1)")).toBeDefined();
});

it("refetches a failed version read when Retry is clicked", async () => {
	const view = await setup();
	api.history.mockRejectedValueOnce(new Error("Version request failed"));

	await view.click("View version 3");
	await until(() => !!view.findButton("Try again"));
	expect(document.querySelector("[data-saved-content]")).toBeNull();

	await view.click("Try again");
	await until(() => document.querySelector("[data-saved-content]") !== null);
	expect(document.querySelector("[data-saved-content]")?.textContent).toBe(
		"Body of version 3",
	);
});

it("keeps the earlier version readable while the comparison loads and retries", async () => {
	const view = await setup();
	const request = Promise.withResolvers<never>();
	api.get.mockReturnValueOnce(request.promise);

	await view.click("View version 1");
	await until(() => document.querySelector("[data-saved-content]") !== null);
	expect(document.querySelector("[data-saved-content]")?.textContent).toBe(
		content(1).text,
	);
	expect(view.findButton("Restore this version")).toBeUndefined();

	await act(async () =>
		request.reject(new Error("Current version request failed")),
	);
	await until(() => !!view.findButton("Try again"));
	expect(view.findButton("Restore this version")).toBeUndefined();
	expect(document.querySelector("[data-saved-content]")?.textContent).toBe(
		content(1).text,
	);

	await view.click("Try again");
	await until(() => document.querySelector("[data-version-changes]") !== null);
	expect(
		document.querySelector("[data-version-changes]")?.textContent,
	).toContain("Body of version");
	expect(
		document.querySelector("[data-version-changes] del")?.textContent,
	).toBe("3");
	expect(view.findButton("Restore this version")?.disabled).toBe(false);
});

it.each([
	{ later: "replacement", earlier: ["Ask the editor."] },
	{ later: "insertion", earlier: [] },
])(
	"marks only the changed words and restores one paragraph alongside a later $later",
	async ({ earlier: adjacent }) => {
		const earlier = documentBody("Ship on **Monday**.", ...adjacent);
		const current = documentBody(
			"Ship on **Tuesday**.",
			"Ask the **reviewer**.",
		);
		const view = await setup((revision) =>
			revision === 1 ? earlier : current,
		);
		api.patch.mockImplementation(
			async ({ patch }: { patch: OsOutputContentPatch }) => {
				const saved = applyOutputPatch(current, patch, {
					documentBlocks: blocksFromRichText,
				});
				expect(saved.richText.content).toEqual([
					earlier.richText.content[0],
					current.richText.content[1],
				]);
				expect(saved.blocks).toEqual([earlier.blocks[0], current.blocks[1]]);
				view.saveVersion(4);
				return {};
			},
		);

		await view.click("View version 1");
		await until(() => !!view.findButton("Restore this part (1 of 2)"));
		const selected = view
			.findButton("Restore this part (1 of 2)")
			?.closest("li");
		expect(selected?.querySelector("del")?.textContent).toBe("Tuesday");
		expect(selected?.querySelector("ins")?.textContent).toBe("Monday");
		await view.click("Restore this part (1 of 2)");
		expect(api.patch).not.toHaveBeenCalled();
		await view.click("Restore");
		await until(() => document.querySelector('[data-version="4"]') !== null);
		expect(document.querySelector('[data-version="4"]')?.textContent).toContain(
			"Current",
		);
		expect(api.revise).not.toHaveBeenCalled();
		expect(api.patch).toHaveBeenCalledExactlyOnceWith({
			outputId,
			baseRevision: 3,
			note: "Restored part of version 1",
			patch: {
				kind: "document",
				ops: [
					{
						op: "splice",
						path: ["richText", "content"],
						hunks: [
							{ at: 0, remove: 1, insert: [earlier.richText.content[0]] },
						],
					},
				],
			},
		});
	},
);

it("keeps what the workspace agent wrote apart from the person's own versions", async () => {
	const saved = [3, 2, 1].map((revision) => ({
		...version(revision),
		createdAt: `2026-11-17T01:0${revision}:00.000Z`,
		author: { name: "Ana", self: true },
		...(revision === 2 ? { throughAgent: true } : {}),
	}));
	await setup(content, saved);
	expect(
		[...document.querySelectorAll("[data-version]")].map((row) =>
			/You[^·]*/.exec(row.textContent ?? "")?.[0].trim(),
		),
	).toEqual(["You", "You, through the workspace agent", "You"]);
});
