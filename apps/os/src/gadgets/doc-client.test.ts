import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextDocument } from "@tedix/api-contract/schemas/os-output-document";
import { blocksFromRichText } from "./doc-engine";
import { mountDocClient } from "./doc-client";
import type { DocClientBridge } from "./doc-client-types";

type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
const workspaceId = "11111111-1111-4111-8111-111111111111",
	outputId = "22222222-2222-4222-8222-222222222222";
const file = {
	workspaceId,
	resourceId: "33333333-3333-4333-8333-333333333333",
};
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function fixture(role = "owner") {
	let revision = 4,
		denied = false,
		// Saves follow an edit within a quarter second. A test about changes
		// that were never saved keeps them unsaved by going offline.
		offline = false,
		gate: Promise<void> | undefined;
	let richText: OsRichTextDocument = {
		type: "doc",
		content: [
			{ type: "paragraph", content: [{ type: "text", text: "Original" }] },
			{
				type: "paragraph",
				attrs: { textAlign: "right", indent: 2 },
				content: [
					{
						type: "text",
						text: "Keep formatting",
						marks: [
							{ type: "bold" },
							{ type: "textStyle", attrs: { color: "#123456" } },
						],
					},
				],
			},
		],
	};
	let content: DocumentContent = {
		kind: "document",
		richText,
		blocks: blocksFromRichText(richText),
		file,
	};
	let retained: { revision: number; content: DocumentContent } | null = null;
	// Who saved the newest revision: a person, or an agent.
	let savedBy = "user";
	// What the server holds at each revision a client has read or saved.
	const stored = new Map<number, DocumentContent>();
	const calls = vi.fn(
		async (method: string, args?: unknown): Promise<unknown> => {
			const input = args as {
				method?: string;
				revision: number;
				baseRevision?: number;
				sinceRevision?: number;
				patch?: OutputPatch;
				content: DocumentContent;
			};
			if (method === "context")
				return {
					workspaceId,
					role,
					gadget: { revision: 3 },
					settings: { slot: "document" },
					grants: [
						{
							slot: "document",
							operations: ["outputs.read", "outputs.write", "outputs.patch"],
						},
					],
				};
			if (denied && method !== "app.draft.clear")
				throw new Error("Source denied");
			if (method === "app.draft.read") return structuredClone(retained);
			if (method === "app.draft.write") {
				retained = structuredClone({
					revision: input.revision,
					content: input.content,
				});
				return null;
			}
			if (method === "app.draft.clear") {
				retained = null;
				return null;
			}
			if (method === "doc.pickWorkspaceFile") return file.resourceId;
			if (method === "app.download") return { filename: "Doc.md" };
			const output = {
				id: outputId,
				title: "Project plan",
				workspaceId,
				kind: "document",
			};
			if (method === "outputs.replace")
				throw new Error("The editor must not send the whole document");
			if (method === "outputs.patch") {
				if (offline) throw new Error("Network unreachable");
				await gate;
				if (input.baseRevision !== revision)
					throw Object.assign(new Error("Output revision changed"), {
						code: "revision_conflict",
					});
				// Only the changed blocks arrive; the server applies them to its
				// copy and rebuilds the plain blocks.
				content = applyOutputPatch(content, input.patch!, {
					documentBlocks: blocksFromRichText,
				});
				revision++;
				stored.set(revision, content);
				return {
					output,
					revision: { revision },
					mergedWith: null,
					catchUp: null,
				};
			}
			if (method === "outputs.changes") {
				const since = stored.get(input.sinceRevision!);
				return {
					output,
					revision: { revision, createdByKind: savedBy },
					patch: since ? diffOutputContent(since, content) : null,
					...(since ? {} : { content: structuredClone(content) }),
				};
			}
			if (method === "outputs.readRevision" && input.revision !== undefined) {
				const earlier = stored.get(input.revision);
				if (!earlier) throw new Error("That version is no longer available");
				return {
					output,
					revision: {
						revision: input.revision,
						content: structuredClone(earlier),
					},
				};
			}
			stored.set(revision, content);
			return {
				output,
				revision: { revision, content: structuredClone(content) },
			};
		},
	);
	const bridge = { call: calls } as DocClientBridge;
	const mount = async () => {
		const root = document.createElement("div");
		root.id = "app";
		document.body.append(root);
		const mounted = await mountDocClient(root, bridge);
		cleanups.push(() => {
			mounted.destroy();
			root.remove();
		});
		return { root, mounted, editor: mounted.editor! };
	};
	return {
		calls,
		bridge,
		mount,
		persisted: () => structuredClone(content),
		retained: () => structuredClone(retained),
		deny: () => {
			denied = true;
		},
		offline: (on: boolean) => {
			offline = on;
		},
		/** Hold the next saves open until the returned function is called. */
		hold() {
			let open = () => {};
			gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			return () => {
				gate = undefined;
				open();
			};
		},
		content: (next: DocumentContent) => {
			content = next;
		},
		external(
			text: string | OsRichTextDocument,
			source: MessageEventSource | null = window.parent,
			by = "user",
		) {
			savedBy = by;
			revision++;
			richText =
				typeof text === "string"
					? {
							type: "doc",
							content: [
								{ type: "paragraph", content: [{ type: "text", text }] },
							],
						}
					: text;
			content = {
				kind: "document",
				richText,
				blocks: blocksFromRichText(richText),
				file,
			};
			window.dispatchEvent(
				new MessageEvent("message", {
					source,
					data: {
						jsonrpc: "2.0",
						method: "tedix/outputs-changed",
						params: { outputs: [{ slot: "document", outputId, revision }] },
					},
				}),
			);
		},
	};
}
const find = (root: HTMLElement, label: string) =>
	[...root.querySelectorAll<HTMLButtonElement>("button")].find((node) => {
		const name = node.getAttribute("aria-label") ?? node.textContent ?? "";
		return name === label || name.startsWith(`${label} `);
	});
const press = (target: HTMLElement, init: KeyboardEventInit) =>
	target.dispatchEvent(
		new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
	);
const fakeClock = () =>
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const saves = (test: ReturnType<typeof fixture>) =>
	test.calls.mock.calls.filter(([method]) => method === "outputs.patch").length;
const statusText = (root: HTMLElement) =>
	root.querySelector(".doc-status")!.textContent;
const saveStatus = (root: HTMLElement) =>
	root.querySelector<HTMLElement>(".editor-save-status")!;

describe("portable rich Doc client", () => {
	it("shares one popup between the block grip and More, and dismisses it on pointerdown or Escape", async () => {
		const { root, editor } = await fixture().mount();
		const grip = root.querySelector<HTMLButtonElement>(".doc-handle")!;
		const block = root.querySelector<HTMLElement>(".doc-block-menu")!;
		const more = root.querySelector<HTMLButtonElement>(".doc-more")!;
		const menu = root.querySelector<HTMLElement>(
			'[role="menu"][aria-label="More"]',
		)!;
		const pointerDown = (target: Element) =>
			target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		const openBlock = () => press(grip, { key: "Enter" });

		vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: 1, inside: 0 });
		editor.view.dom.dispatchEvent(
			new MouseEvent("mousemove", { bubbles: true }),
		);
		openBlock();
		expect(block.hidden).toBe(false);
		pointerDown(grip);
		pointerDown(block.querySelector("button")!);
		expect(block.hidden).toBe(false);

		// A child can consume the pointer event after the capture listener sees it.
		editor.view.dom.addEventListener(
			"pointerdown",
			(event) => event.stopPropagation(),
			{ once: true },
		);
		pointerDown(editor.view.dom);
		expect(block.hidden).toBe(true);
		openBlock();
		expect(press(block.querySelector("button")!, { key: "Escape" })).toBe(
			false,
		);
		expect(block.hidden).toBe(true);

		openBlock();
		more.click();
		expect(block.hidden).toBe(true);
		expect(menu.hidden).toBe(false);
		openBlock();
		expect(menu.hidden).toBe(true);
		expect(block.hidden).toBe(false);

		more.click();
		pointerDown(more);
		more.click();
		expect(menu.hidden).toBe(true);
		more.click();
		expect(press(document.body, { key: "Escape" })).toBe(false);
		expect(menu.hidden).toBe(true);
	});

	it("clears table controls when deleting the last row without adding a row elsewhere", async () => {
		const { root, editor } = await fixture().mount();
		editor.commands.setContent(
			"<table><tr><td>Remove me</td></tr></table>" +
				"<p>Between tables</p>" +
				"<table><tr><td>Keep me</td></tr></table>",
		);
		const rowPill = root.querySelector<HTMLButtonElement>(
			".doc-table-pill.row",
		)!;
		const addRow = root.querySelector<HTMLButtonElement>(".doc-table-add.row")!;
		const menu = root.querySelector<HTMLElement>(".doc-table-menu")!;
		const hover = (cell: HTMLElement) =>
			cell.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));

		hover(root.querySelector("td")!);
		expect(addRow.hidden).toBe(false);
		rowPill.click();
		const deleteRow = [...menu.querySelectorAll("button")].find(
			(button) => button.textContent === "Delete row",
		)!;
		deleteRow.click();
		expect(root.querySelectorAll("tr")).toHaveLength(1);
		expect(root.querySelector("td")?.textContent).toBe("Keep me");
		expect(menu.hidden).toBe(true);
		expect(
			root.querySelectorAll(".doc-table-pill[hidden], .doc-table-add[hidden]"),
		).toHaveLength(4);

		const remaining = editor.state.doc;
		expect(() => addRow.onclick!(new PointerEvent("click"))).not.toThrow();
		expect(editor.state.doc).toBe(remaining);

		hover(root.querySelector("td")!);
		addRow.click();
		expect(root.querySelectorAll("tr")).toHaveLength(2);
	});

	it("keeps a dismissed slash menu closed on transactions at the same slash", async () => {
		const { root, editor } = await fixture().mount();
		const slash = root.querySelector<HTMLElement>(".doc-slash")!;
		editor.commands.insertContent("/");
		expect(slash.hidden).toBe(false);
		expect(press(editor.view.dom, { key: "Escape" })).toBe(false);
		expect(slash.hidden).toBe(true);
		editor.view.dispatch(editor.state.tr);
		expect(slash.hidden).toBe(true);
	});

	it("keeps edits made during a save and saves them next, one save at a time", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		fakeClock();
		const release = test.hold();
		editor.commands.insertContentAt(1, "First ");
		const saving = mounted.save();
		await vi.advanceTimersByTimeAsync(0);
		expect(saveStatus(root).textContent).toBe("Saving…");
		const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
		window.dispatchEvent(new Event("offline"));
		expect(saveStatus(root)).toMatchObject({
			textContent: "Offline",
			role: "status",
		});
		expect(saveStatus(root).getAttribute("aria-label")).toBe("Save status");
		online.mockReturnValue(true);
		window.dispatchEvent(new Event("online"));
		editor.commands.insertContentAt(1, "Second ");
		void mounted.save();
		void mounted.save();
		const typed = editor.state.doc;
		release();
		await saving;
		expect(editor.state.doc).toBe(typed);
		expect(mounted.dirty).toBe(true);
		await mounted.save();
		expect(saves(test)).toBe(2);
		expect(mounted.dirty).toBe(false);
		expect(test.persisted().richText!.content[0]!.content![0]!.text).toBe(
			"Second First Original",
		);
		expect(saveStatus(root).textContent).toBe("Saved");
	});
	it("saves when the tab is hidden and on the save shortcut", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		editor.commands.insertContentAt(1, "Leaving ");
		window.dispatchEvent(new Event("pagehide"));
		await vi.waitFor(() => expect(mounted.dirty).toBe(false));
		expect(statusText(root)).toBe("");
		editor.commands.insertContentAt(1, "Shortcut ");
		expect(press(editor.view.dom, { key: "s", metaKey: true })).toBe(false);
		await vi.waitFor(() => expect(saveStatus(root).textContent).toBe("Saved"));
		expect(saves(test)).toBe(2);
	});
	it("reports a rejecting save and stops document export", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		fakeClock();
		editor.commands.insertContentAt(1, "Unsaved ");
		vi.spyOn(editor, "getJSON").mockImplementation(() => {
			throw new Error("Could not read the editor");
		});

		find(root, "More")!.click();
		find(root, "Export as PDF")!.click();
		await vi.advanceTimersByTimeAsync(0);

		expect(statusText(root)).toBe("Could not read the editor");
		expect(root.querySelector(".doc-status")?.getAttribute("data-error")).toBe(
			"true",
		);
		expect(test.calls).not.toHaveBeenCalledWith(
			"app.exportOutput",
			expect.anything(),
		);
	});
	it("restores a tab draft after an authorized read and quietly keeps it over a newer save to the same words", async () => {
		const test = fixture(),
			first = await test.mount();
		fakeClock();
		test.offline(true);
		first.editor.commands.insertContentAt(1, "My draft ");
		await vi.advanceTimersByTimeAsync(1000);
		first.mounted.destroy();
		first.root.remove();
		vi.useRealTimers();
		test.offline(false);
		expect(test.retained()?.revision).toBe(4);
		test.external("Newer saved version");
		const second = await test.mount();
		expect(second.editor.getText()).toContain("My draft");
		expect(second.root.textContent).toContain("Restored your unsaved changes");
		await second.mounted.save();
		expect(second.editor.getText()).toContain("My draft");
		expect(second.root.textContent).not.toContain("Keep mine");
		expect(second.root.textContent).not.toContain("Use theirs");
		await second.mounted.save();
		expect(second.mounted.dirty).toBe(false);
		expect(test.persisted().richText!.content[0]!.content![0]!.text).toBe(
			"My draft Original",
		);
		expect(test.retained()).toBeNull();
	});
	it("refreshes clean documents only from the parent, quietly, and fails closed on lost source access", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		const saved = test.persisted().richText!;
		const editableChanges = vi.spyOn(editor, "setEditable");
		test.external("Untrusted", null);
		expect(editor.getText()).toContain("Original");
		// The caret sits in the second paragraph while the first one changes.
		const caret = editor.state.doc.child(0).nodeSize + 5;
		editor.commands.setTextSelection(caret);
		test.external({
			...saved,
			content: [
				{
					type: "paragraph",
					content: [{ type: "text", text: "Agent edited this" }],
				},
				saved.content[1]!,
			],
		});
		await vi.waitFor(() =>
			expect(editor.getText()).toContain("Agent edited this"),
		);
		expect(statusText(root)).toBe("");
		expect(root.textContent).not.toContain("Loading");
		expect(editableChanges).not.toHaveBeenCalled();
		expect(editor.state.selection.from).toBe(
			editor.state.doc.child(0).nodeSize + 5,
		);
		expect(editor.state.doc.child(1).textContent).toBe("Keep formatting");
		expect(editor.can().undo()).toBe(false);
		expect(saves(test)).toBe(0);
		test.deny();
		test.external("No longer readable");
		await vi.waitFor(() => expect(root.textContent).toContain("Source denied"));
		expect(root.querySelector<HTMLElement>(".doc-page")!.hidden).toBe(true);
		expect(editor.isEditable).toBe(false);
		expect(find(root, "Try again")).toBeDefined();
	});
	it("merges after a save that lost the race to someone else's save", async () => {
		const test = fixture(),
			{ editor, mounted } = await test.mount();
		const second = editor.state.doc.child(0).nodeSize + 1;
		editor.commands.insertContentAt(second, "Mine: ");
		const saved = test.persisted().richText!;
		// Their save lands, but its notice has not arrived yet.
		test.external(
			{
				...saved,
				content: [
					{ type: "paragraph", content: [{ type: "text", text: "Theirs" }] },
					saved.content[1]!,
				],
			},
			null,
		);
		await mounted.save();
		expect(mounted.dirty).toBe(false);
		expect(editor.getText()).toContain("Theirs");
		const merged = test.persisted().richText!.content;
		expect(merged[0]!.content![0]!.text).toBe("Theirs");
		expect(merged[1]!.content![0]!.text).toBe("Mine: Keep formatting");
	});
	it("keeps saving through a clash on the same paragraph, with the person's words", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		editor.commands.insertContentAt(1, "Mine ");
		test.external("Theirs");
		await vi.waitFor(() =>
			expect(test.calls).toHaveBeenCalledWith(
				"outputs.readRevision",
				expect.anything(),
			),
		);
		await mounted.save();
		expect(saves(test)).toBe(1);
		expect(editor.getText()).toContain("Mine Original");
		expect(statusText(root)).not.toContain("Use theirs");
		expect(mounted.dirty).toBe(false);
	});
	it("closes the color palette on a click outside it and on Esc", async () => {
		const { root } = await fixture().mount();
		const palette = root.querySelector<HTMLElement>(".doc-colors")!;
		const page = root.querySelector<HTMLElement>(".doc-page")!;
		find(root, "Color")!.click();
		expect(palette.hidden).toBe(false);
		page.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(palette.hidden).toBe(true);
		find(root, "Color")!.click();
		press(palette.querySelector("button")!, { key: "Escape" });
		expect(palette.hidden).toBe(true);
	});
	it("keeps original Markdown image links when stored pictures cannot be embedded", async () => {
		const test = fixture();
		const unavailable = "tedix-asset:missing";
		const available = "tedix-asset:available";
		const embedded = "data:image/png;base64,AA==";
		const richText: OsRichTextDocument = {
			type: "doc",
			content: [
				{ type: "image", attrs: { src: unavailable, alt: "Missing" } },
				{ type: "image", attrs: { src: available, alt: "Available" } },
				{ type: "image", attrs: { src: unavailable, alt: "Repeated" } },
			],
		};
		test.content({
			...test.persisted(),
			richText,
			blocks: blocksFromRichText(richText),
		});
		const answer = test.calls.getMockImplementation()!;
		test.calls.mockImplementation(async (method, args) => {
			if (method === "outputs.image") {
				if ((args as { url: string }).url === unavailable)
					throw new Error("Picture unavailable");
				return { dataUrl: embedded };
			}
			return answer(method, args);
		});
		const { root } = await test.mount();
		find(root, "More")!.click();
		find(root, "Export as Markdown")!.click();

		await vi.waitFor(() => {
			expect(statusText(root)).toContain("2 pictures couldn't be embedded");
		});
		expect(test.calls).toHaveBeenCalledWith("app.download", {
			filename: "Project plan.md",
			mimeType: "text/markdown",
			text: `![Missing](${unavailable})\n\n![Available](${embedded})\n\n![Repeated](${unavailable})\n`,
		});
	});
	it("keeps read-only users out of editing and reports oversized saves without dropping the draft", async () => {
		const readonly = fixture("use"),
			view = await readonly.mount();
		expect(view.editor.isEditable).toBe(false);
		expect(find(view.root, "Bold")).toBeUndefined();
		expect(view.root.textContent).toContain("Read only");
		expect(find(view.root, "Export as PDF")).toBeDefined();
		expect(
			readonly.calls.mock.calls.some(([method]) => method === "app.draft.read"),
		).toBe(false);
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		const answer = test.calls.getMockImplementation()!;
		let refusal: string | undefined = "too_large";
		test.calls.mockImplementation(async (method, args) => {
			if (method === "outputs.patch" && refusal)
				throw Object.assign(new Error(refusal), { code: refusal });
			return answer(method, args);
		});
		editor.commands.insertContentAt(1, "Large ");
		await mounted.save();
		expect(statusText(root)).toBe(
			"This file is over the 8 MB limit, so new changes are not saved. Remove or shrink large images.",
		);
		// Sending the same document again cannot work, so no retry is offered.
		expect(find(root, "Try again")).toBeUndefined();
		expect(mounted.dirty).toBe(true);
		expect(saves(test)).toBe(1);
		// A failure that may pass keeps its own words and the manual retry.
		refusal = "host_error";
		await mounted.save();
		expect(statusText(root)).toContain("Your changes are kept here.");
		expect(find(root, "Try again")).toBeDefined();
		refusal = undefined;
		await mounted.save();
		expect(mounted.dirty).toBe(false);
	});

	it("saves rich content above the app-call argument limit through the fenced output capability", async () => {
		const test = fixture(),
			{ editor, mounted } = await test.mount();
		editor.commands.insertContentAt(1, "x".repeat(70_000));
		await mounted.save();
		expect(mounted.dirty).toBe(false);
		expect(test.calls).toHaveBeenCalledWith(
			"outputs.patch",
			expect.objectContaining({ slot: "document", baseRevision: 4 }),
		);
		expect(JSON.stringify(test.persisted()).length).toBeGreaterThan(65_536);
	});
});
