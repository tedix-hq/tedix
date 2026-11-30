import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Editor } from "@tiptap/core";
import type {
	OsOutputContent,
	OsRichTextDocument,
} from "@tedix/api-contract/schemas/os-workspaces";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { blocksFromRichText } from "./doc-engine";
import { mountDocClient, type DocClientBridge } from "./doc-client";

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
const click = (root: HTMLElement, label: string) => {
	const button = find(root, label);
	expect(button, label).toBeDefined();
	button!.click();
};
/** Toolbar state is refreshed once per animation frame. */
const frame = () =>
	new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const press = (target: HTMLElement, init: KeyboardEventInit) =>
	target.dispatchEvent(
		new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
	);
const fakeClock = () =>
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const saves = (test: ReturnType<typeof fixture>) =>
	test.calls.mock.calls.filter(([method]) => method === "outputs.patch").length;
const patches = (test: ReturnType<typeof fixture>) =>
	test.calls.mock.calls
		.filter(([method]) => method === "outputs.patch")
		.map(([, args]) => (args as { patch: OutputPatch }).patch);
const statusText = (root: HTMLElement) =>
	root.querySelector(".doc-status")!.textContent;
const saveStatus = (root: HTMLElement) =>
	root.querySelector<HTMLElement>(".editor-save-status")!;

describe("portable rich Doc client", () => {
	it.each(["owner", "view"])(
		"leaves file-only outputs to the host preview for %s access",
		async (role) => {
			const test = fixture(role);
			const content = canonicalizeOutputContent({
				kind: "document",
				blocks: [],
				file,
			}) as DocumentContent;
			test.content(content);
			const { root, mounted } = await test.mount();
			expect(mounted.editor).toBeUndefined();
			expect(mounted.dirty).toBe(false);
			expect(root.querySelector<HTMLElement>(".doc-toolbar")!.hidden).toBe(
				true,
			);
			expect(root.querySelector<HTMLElement>(".doc-page")!.hidden).toBe(true);
			expect(statusText(root)).toBe("");
			expect(find(root, "Try again")).toBeUndefined();
			expect(test.calls.mock.calls.map(([method]) => method)).toEqual([
				"context",
				"outputs.readRevision",
			]);
			expect(test.persisted()).toEqual(content);
		},
	);
	it("names the writing surface and keeps one toolbar row with the rest in a menu", async () => {
		const test = fixture();
		const { root, editor } = await test.mount();
		expect(
			root.querySelector(
				'[role="textbox"][aria-label="Document writing area"][aria-multiline="true"]',
			),
		).toBe(editor.view.dom);
		const toolbar = root.querySelector('[role="toolbar"]')!;
		for (const label of [
			"Undo",
			"Bold",
			"Italic",
			"Bulleted list",
			"To-do list",
			"Link",
			"Image",
			"Table",
			"More",
		])
			expect(toolbar.contains(find(root, label)!), label).toBe(true);
		expect(find(root, "Bold")!.title).toMatch(/^Bold (⌘|Ctrl\+)B$/);
		expect(find(root, "Save document")).toBeUndefined();
		expect(find(root, "Reload saved document")).toBeUndefined();
		expect(root.querySelector("h1")).toBeNull();
		const menu = root.querySelector<HTMLElement>('[role="menu"]')!;
		expect(menu.hidden).toBe(true);
		click(root, "More");
		expect(menu.hidden).toBe(false);
		expect(
			[...menu.querySelectorAll('[role="menuitem"]')].map(
				(node) => node.textContent || node.getAttribute("aria-label"),
			),
		).toEqual([
			"Align left",
			"Align center",
			"Align right",
			"Align justify",
			"Note",
			"Collapsible section",
			"Divider",
			"Keyboard shortcuts Ctrl+/",
			"Export as Markdown",
			"Export as Word",
			"Export as PDF",
			"Export as PDF with title and revision",
			"Export as HTML",
			"Export as PNG",
		]);
		press(menu, { key: "Escape" });
		expect(menu.hidden).toBe(true);
		// Table opens the size picker; Enter inserts the 3 × 3 it starts on.
		expect(find(root, "Add row below")).toBeUndefined();
		click(root, "Table");
		const picker = root.querySelector<HTMLElement>(".doc-table-picker")!;
		expect(picker.hidden).toBe(false);
		expect(picker.textContent).toContain("3 × 3");
		press(picker.querySelector(".doc-table-grid")!, { key: "Enter" });
		expect(
			editor.getJSON().content?.some((node) => node.type === "table"),
		).toBe(true);
		await frame();
		click(root, "Bold");
		await frame();
		expect(find(root, "Bold")!.getAttribute("aria-pressed")).toBe("true");
	});
	it("starts a fresh empty canonical document without requiring native initialization", async () => {
		const test = fixture();
		test.content(
			canonicalizeOutputContent({
				kind: "document",
				blocks: [],
			}) as DocumentContent,
		);
		const { root, editor, mounted } = await test.mount();
		expect(mounted.dirty).toBe(false);
		expect(root.querySelector(".tiptap p")?.getAttribute("data-hint")).toBe(
			"Start writing…",
		);
		editor.commands.insertContent("Fresh gadget document");
		expect(root.querySelector(".tiptap [data-hint]")).toBeNull();
		await mounted.save();
		expect(mounted.dirty).toBe(false);
		expect(test.persisted().blocks).toEqual([
			{ type: "paragraph", text: "Fresh gadget document" },
		]);
		expect(test.persisted().richText?.content[0]?.type).toBe("paragraph");
	});
	it("names the empty heading or list line the caret is in", async () => {
		const test = fixture();
		const answer = test.calls.getMockImplementation()!;
		test.calls.mockImplementation(async (method, args) =>
			method === "outputs.image"
				? { dataUrl: "data:image/png;base64,AAAA" }
				: answer(method, args),
		);
		const { root, editor } = await test.mount();
		editor.commands.insertContentAt(editor.state.doc.content.size, {
			type: "heading",
			attrs: { level: 2 },
		});
		editor.state.doc.forEach((node, offset) => {
			if (node.type.name === "heading")
				editor.commands.setTextSelection(offset + 1);
		});
		expect(root.querySelector(".tiptap h2")?.getAttribute("data-hint")).toBe(
			"Heading 2",
		);
		editor.commands.setTextSelection(2);
		expect(root.querySelector(".tiptap [data-hint]")).toBeNull();
	});

	it("saves by itself after a pause without touching the caret, focus or document on screen", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		expect(mounted.dirty).toBe(false);
		expect(statusText(root)).toBe("");
		const untouched = test.persisted().richText!.content[1];
		const editableChanges = vi.spyOn(editor, "setEditable");
		fakeClock();
		editor
			.chain()
			.setTextSelection({ from: 1, to: 9 })
			.toggleBold()
			.toggleItalic()
			.run();
		expect(mounted.dirty).toBe(true);
		await vi.advanceTimersByTimeAsync(200);
		expect(saves(test)).toBe(0);
		const shown = editor.state.doc,
			selection = editor.state.selection;
		// 220 ms after the last edit the change is sent as a patch. This first
		// save also writes the second paragraph the way the editor spells its
		// formatting; from then on only edited blocks travel.
		await vi.advanceTimersByTimeAsync(30);
		expect(test.calls).toHaveBeenCalledWith(
			"outputs.patch",
			expect.objectContaining({ slot: "document", baseRevision: 4 }),
		);
		expect(patches(test)[0]!.ops.map((op) => [op.op, op.path])).toEqual([
			["splice", ["richText", "content"]],
		]);
		// The attached file is not part of what the editor sends, and stays.
		expect(test.persisted().file).toEqual(file);
		expect(mounted.dirty).toBe(false);
		expect(editor.state.doc).toBe(shown);
		expect(editor.state.selection).toBe(selection);
		expect(editableChanges).not.toHaveBeenCalled();
		expect(editor.isEditable).toBe(true);
		expect(statusText(root)).toBe("");
		expect(test.retained()).toBeNull();
		expect(test.persisted().richText!.content[0]!.content![0]!.marks).toEqual(
			expect.arrayContaining([{ type: "bold" }, { type: "italic" }]),
		);
		const preserved = test.persisted().richText!.content[1]!;
		expect(preserved.attrs).toMatchObject(untouched!.attrs!);
		expect(preserved.content![0]!.text).toBe("Keep formatting");
		expect(preserved.content![0]!.marks).toEqual(
			expect.arrayContaining([
				{ type: "bold" },
				expect.objectContaining({
					type: "textStyle",
					attrs: expect.objectContaining({ color: "#123456" }),
				}),
			]),
		);
		// A second edit builds on the revision the first save produced.
		editor.commands.insertContentAt(1, "Next ");
		await vi.advanceTimersByTimeAsync(1600);
		expect(test.calls).toHaveBeenLastCalledWith(
			"app.draft.clear",
			expect.anything(),
		);
		expect(saves(test)).toBe(2);
		expect(mounted.dirty).toBe(false);
		// Only the edited paragraph travelled: one block in, one block out.
		expect(patches(test)[1]).toEqual({
			kind: "document",
			ops: [
				{
					op: "splice",
					path: ["richText", "content"],
					hunks: [
						{
							at: 0,
							remove: 1,
							insert: [expect.objectContaining({ type: "paragraph" })],
						},
					],
				},
			],
		});
		expect(JSON.stringify(patches(test)[1])).not.toContain("Keep formatting");
		expect(test.calls).toHaveBeenCalledWith(
			"outputs.patch",
			expect.objectContaining({ baseRevision: 5 }),
		);
	});
	it("does not wait longer than 1.2 seconds while someone keeps typing", async () => {
		const test = fixture(),
			{ editor } = await test.mount();
		fakeClock();
		// A keystroke every 200 ms never leaves a 220 ms pause.
		for (let stroke = 0; stroke < 5; stroke++) {
			editor.commands.insertContentAt(1, "a");
			await vi.advanceTimersByTimeAsync(200);
		}
		expect(saves(test)).toBe(0);
		editor.commands.insertContentAt(1, "a");
		await vi.advanceTimersByTimeAsync(200);
		expect(saves(test)).toBe(1);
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
	it("moves complete blocks from the keyboard with native undo and keeps table, tasks, details and embedded images", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		editor.commands.setTextSelection(2);
		expect(find(root, "Move block down")).toBeUndefined();
		press(editor.view.dom, { key: "ArrowDown", altKey: true, shiftKey: true });
		expect(editor.state.doc.child(0).textContent).toBe("Keep formatting");
		await frame();
		click(root, "Undo");
		expect(editor.state.doc.child(0).textContent).toBe("Original");
		editor.state.doc.forEach((node, offset) => {
			if (node.type.name === "heading")
				editor.commands.setTextSelection(offset + 1);
		});
		click(root, "Table");
		press(root.querySelector(".doc-table-grid")!, { key: "Enter" });
		expect(root.querySelectorAll(".tiptap th")).toHaveLength(3);
		editor
			.chain()
			.focus()
			.insertContent([
				{
					type: "taskList",
					content: [
						{
							type: "taskItem",
							attrs: { checked: true },
							content: [
								{
									type: "paragraph",
									content: [{ type: "text", text: "Done" }],
								},
							],
						},
					],
				},
				{
					type: "details",
					content: [
						{
							type: "detailsSummary",
							content: [{ type: "text", text: "Summary" }],
						},
						{
							type: "detailsContent",
							content: [
								{
									type: "paragraph",
									content: [{ type: "text", text: "Details" }],
								},
							],
						},
					],
				},
				{
					type: "image",
					attrs: {
						src: "data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==",
						alt: "Diagram",
						width: 100,
						height: 100,
					},
				},
			])
			.run();
		const types = JSON.stringify(editor.getJSON());
		expect(types).toContain('"taskList"');
		expect(types).toContain('"details"');
		expect(types).toContain('"image"');
	});
	it("stores an inserted picture with the file and draws it from the host's copy", async () => {
		const reference = `tedix-asset:${"d".repeat(64)}`;
		const copy = "data:image/png;base64,Y29weQ==";
		const test = fixture();
		const answer = test.calls.getMockImplementation()!;
		test.calls.mockImplementation(async (method, args) => {
			if (method === "outputs.uploadImage") return { reference };
			if (method === "outputs.image") {
				expect(args).toEqual({ slot: "document", url: reference });
				return { dataUrl: copy };
			}
			return answer(method, args);
		});
		// The picture is measured before it is stored; jsdom loads no images.
		vi.stubGlobal(
			"Image",
			class {
				naturalWidth = 200;
				naturalHeight = 100;
				onload: (() => void) | null = null;
				set src(_value: string) {
					queueMicrotask(() => this.onload?.());
				}
			},
		);
		cleanups.push(() => vi.unstubAllGlobals());
		const { root, editor } = await test.mount();
		const input = root.querySelector<HTMLInputElement>("input[type=file]")!;
		Object.defineProperty(input, "files", {
			configurable: true,
			value: [new File(["picture"], "chart.png", { type: "image/png" })],
		});
		input.dispatchEvent(new Event("change"));
		await vi.waitFor(() =>
			expect(JSON.stringify(editor.getJSON())).toContain(reference),
		);
		expect(test.calls).toHaveBeenCalledWith("outputs.uploadImage", {
			slot: "document",
			dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
		});
		const picture = () => root.querySelector<HTMLImageElement>("img")!;
		await vi.waitFor(() => expect(picture().getAttribute("src")).toBe(copy));
		expect(picture().dataset.linkedImage).toBe(reference);
		// The document keeps the reference: the copy is only what is drawn.
		expect(JSON.stringify(editor.getJSON())).not.toContain(copy);
		expect(
			test.calls.mock.calls.filter(([method]) => method === "outputs.image"),
		).toHaveLength(1);
	});
	it("applies, edits and removes a link from the pop-up", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		const form = root.querySelector<HTMLFormElement>(".doc-link")!,
			input = form.querySelector("input")!;
		const submit = () =>
			form.dispatchEvent(
				new Event("submit", { bubbles: true, cancelable: true }),
			);
		editor.commands.setTextSelection({ from: 1, to: 9 });
		expect(form.hidden).toBe(true);
		press(editor.view.dom, { key: "k", ctrlKey: true });
		expect(form.hidden).toBe(false);
		input.value = "example.test/page";
		submit();
		expect(form.hidden).toBe(true);
		expect(editor.getAttributes("link").href).toBe("https://example.test/page");
		click(root, "Link");
		expect(input.value).toBe("https://example.test/page");
		press(input, { key: "Escape" });
		expect(form.hidden).toBe(true);
		click(root, "Link");
		input.value = "";
		submit();
		expect(editor.isActive("link")).toBe(false);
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
	it("merges a restored draft with a newer save to another paragraph without asking", async () => {
		const paragraphs = (...values: string[]) => ({
			type: "doc" as const,
			content: values.map((value) => ({
				type: "paragraph",
				content: [{ type: "text", text: value }],
			})),
		});
		const test = fixture();
		test.external(paragraphs("Slide notes", "Her paragraph"));
		const first = await test.mount();
		fakeClock();
		test.offline(true);
		first.editor.commands.insertContentAt(1, "My ");
		await vi.advanceTimersByTimeAsync(1000);
		first.mounted.destroy();
		first.root.remove();
		vi.useRealTimers();
		test.offline(false);
		const basis = test.retained()!.revision;
		test.external(paragraphs("Slide notes", "Her newer paragraph"));
		const second = await test.mount();
		await second.mounted.save();
		await vi.waitFor(() =>
			expect(second.editor.getText()).toBe(
				"My Slide notes\n\nHer newer paragraph",
			),
		);
		expect(second.root.textContent).not.toContain("Keep mine");
		expect(test.calls).toHaveBeenCalledWith(
			"outputs.readRevision",
			expect.objectContaining({ revision: basis }),
		);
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
	it("merges someone else's save into a draft that changed another paragraph without saying anything", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		const second = editor.state.doc.child(0).nodeSize + 1;
		editor.commands.insertContentAt(second, "Mine: ");
		const saved = test.persisted().richText!;
		test.external({
			...saved,
			content: [
				{ type: "paragraph", content: [{ type: "text", text: "Theirs" }] },
				saved.content[1]!,
			],
		});
		await vi.waitFor(() => expect(editor.getText()).toContain("Theirs"));
		expect(statusText(root)).toBe("");
		expect(editor.getText()).toContain("Mine: Keep formatting");
		await mounted.save();
		const merged = test.persisted().richText!.content;
		expect(merged[0]!.content![0]!.text).toBe("Theirs");
		expect(merged[1]!.content![0]!.text).toBe("Mine: Keep formatting");
		expect(merged[1]!.attrs).toMatchObject({ textAlign: "right", indent: 2 });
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
	it("keeps both people's changes to different words of one paragraph, formatting included, without asking", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		const second = editor.state.doc.child(0).nodeSize + 1;
		// Mine: a word at the start of the bold, coloured run.
		editor.commands.insertContentAt(second, "Please ");
		const saved = test.persisted().richText!;
		const run = saved.content[1]!.content![0]!;
		// Theirs: the last word of the same run.
		test.external({
			...saved,
			content: [
				saved.content[0]!,
				{
					...saved.content[1]!,
					content: [{ ...run, text: "Keep styling" }],
				},
			],
		});
		await vi.waitFor(() =>
			expect(editor.getText()).toContain("Please Keep styling"),
		);
		expect(statusText(root)).toBe("");
		await mounted.save();
		const merged = test.persisted().richText!.content[1]!;
		expect(merged.content!.map((node) => node.text).join("")).toBe(
			"Please Keep styling",
		);
		for (const node of merged.content!)
			expect(node.marks).toEqual(
				expect.arrayContaining([
					{ type: "bold" },
					expect.objectContaining({
						type: "textStyle",
						attrs: expect.objectContaining({ color: "#123456" }),
					}),
				]),
			);
		expect(merged.attrs).toMatchObject({ textAlign: "right", indent: 2 });
	});
	it("keeps the person's words where both changed them and the rest from both, without asking", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		const text = (value: string) => ({
			type: "doc" as const,
			content: [
				{ type: "paragraph", content: [{ type: "text", text: value }] },
			],
		});
		test.external(text("The launch is on Monday and the owner is Ada."));
		await vi.waitFor(() => expect(editor.getText()).toContain("Monday"));
		const at = (word: string) => editor.getText().indexOf(word) + 1;
		editor
			.chain()
			.insertContentAt({ from: at("Monday"), to: at("Monday") + 6 }, "Friday")
			.insertContentAt({ from: at("The"), to: at("The") + 3 }, "Our")
			.run();
		test.external(text("The launch is on Sunday and the owner is Bob."));
		await vi.waitFor(() =>
			expect(editor.getText()).toBe(
				"Our launch is on Friday and the owner is Bob.",
			),
		);
		expect(root.textContent).not.toContain("Use theirs");
		expect(root.textContent).not.toContain("Keep mine");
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
	it("lets someone invited to edit through a link write, without the picture and file exports their page lacks", async () => {
		const { root, editor } = await fixture("edit").mount();
		expect(editor.isEditable).toBe(true);
		expect(find(root, "Bold")).toBeDefined();
		expect(find(root, "Image")).toBeUndefined();
		expect(find(root, "Export as Markdown")).toBeDefined();
		expect(find(root, "Export as PDF")).toBeUndefined();
		expect(find(root, "Export as Word")).toBeUndefined();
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
	it("tries a passing save failure again by itself before saying anything", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		const answer = test.calls.getMockImplementation()!;
		let failing = true;
		test.calls.mockImplementation(async (method, args) => {
			if (method === "outputs.patch" && failing)
				throw Object.assign(new Error("Database temporarily unavailable"), {
					code: "host_error",
				});
			return answer(method, args);
		});
		fakeClock();
		editor.commands.insertContentAt(1, "Retry ");
		await vi.advanceTimersByTimeAsync(230);
		expect(saves(test)).toBe(1);
		expect(statusText(root)).toBe("");
		expect(find(root, "Try again")).toBeUndefined();
		expect(mounted.dirty).toBe(true);
		// Tried again after 40 ms, then 80 ms, then 160 ms, saying nothing.
		await vi.advanceTimersByTimeAsync(20);
		expect(saves(test)).toBe(1);
		await vi.advanceTimersByTimeAsync(30);
		expect(saves(test)).toBe(2);
		await vi.advanceTimersByTimeAsync(90);
		expect(saves(test)).toBe(3);
		expect(statusText(root)).toBe("");
		failing = false;
		await vi.advanceTimersByTimeAsync(170);
		expect(saves(test)).toBe(4);
		expect(mounted.dirty).toBe(false);
		expect(statusText(root)).toBe("");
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
	it("saves pending edits first, then exports rich Word and PDF from the saved document", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		editor.commands.insertContentAt(1, "Late edit ");
		for (const [format, label, revisionHeader] of [
			["docx", "Word"],
			["pdf", "PDF"],
			["pdf", "PDF with title and revision", true],
		] as const) {
			click(root, `Export as ${label}`);
			await vi.waitFor(() =>
				expect(test.calls).toHaveBeenCalledWith("app.exportOutput", {
					slot: "document",
					format,
					...(revisionHeader ? { revisionHeader: true } : {}),
					expectedRevision: 5,
				}),
			);
			await vi.waitFor(() =>
				expect(statusText(root)).toBe(`Exported as ${label}.`),
			);
		}
		expect(mounted.dirty).toBe(false);
		expect(test.persisted().richText!.content[0]!.content![0]!.text).toBe(
			"Late edit Original",
		);
	});
	describe("changes someone else makes while the document is open", () => {
		const para = (text: string, marks?: { type: string }[]) => ({
			type: "paragraph",
			content: [{ type: "text", text, ...(marks ? { marks } : {}) }],
		});
		const body = (...content: object[]) =>
			({ type: "doc", content }) as OsRichTextDocument;
		const lit = (root: HTMLElement) =>
			[...root.querySelectorAll(".doc-landed, .doc-landed-words")].map(
				(node) =>
					`${node.className.includes("words") ? "words" : "block"}:${node.textContent}@${(node as HTMLElement).style.animationDelay}`,
			);
		const texts = (editor: Editor) => {
			const all: string[] = [];
			editor.state.doc.forEach((node) => all.push(node.textContent));
			return all;
		};
		async function opened() {
			const test = fixture(),
				view = await test.mount();
			test.external(body(para("One fine day"), para("Two"), para("Three")));
			await vi.waitFor(() => expect(view.editor.getText()).toContain("Three"));
			return { test, ...view };
		}
		it("lights the changed words and the new blocks one after another, then lets go", async () => {
			const { test, root, editor } = await opened();
			fakeClock();
			test.external(
				body(
					para("One rainy day"),
					para("Two"),
					para("New here"),
					para("Three"),
					para("And last"),
				),
			);
			await vi.waitFor(() => expect(editor.getText()).toContain("And last"));
			expect(lit(root)).toEqual([
				"words:rainy@0ms",
				"block:New here@140ms",
				"block:And last@280ms",
			]);
			// Someone else's save is not this person's edit: nothing to save or undo.
			expect(editor.can().undo()).toBe(false);
			expect(saves(test)).toBe(0);
			expect(statusText(root)).toBe("");
			await vi.advanceTimersByTimeAsync(2_700);
			expect(lit(root)).toEqual([]);
		});
		it("lights a changed table cell and list item, not the whole table or list", async () => {
			const { test, root, editor } = await opened();
			const list = (...items: string[]) => ({
				type: "bulletList",
				content: items.map((item) => ({
					type: "listItem",
					content: [para(item)],
				})),
			});
			test.external(body(para("Top"), list("alpha", "beta", "gamma")));
			await vi.waitFor(() => expect(editor.getText()).toContain("gamma"));
			test.external(body(para("Top"), list("alpha", "beta two", "gamma")));
			await vi.waitFor(() => expect(editor.getText()).toContain("beta two"));
			expect(lit(root)).toEqual(["words: two@0ms"]);
			test.external(
				body(para("Top"), list("alpha", "beta two", "gamma", "delta")),
			);
			await vi.waitFor(() => expect(editor.getText()).toContain("delta"));
			expect(lit(root)).toHaveLength(1);
			expect(lit(root)[0]).toMatch(/^block:.*delta/);
		});
		it("keeps the light on the changed words while the person types above them", async () => {
			const { test, root, editor } = await opened();
			test.external(
				body(para("One fine day"), para("Two"), para("Three times")),
			);
			await vi.waitFor(() => expect(editor.getText()).toContain("times"));
			editor.commands.insertContentAt(1, "Mine. ");
			expect(lit(root)).toEqual(["words: times@0ms"]);
		});
		it("offers to undo an agent's change, and undoes it as a new saved change", async () => {
			const { test, root, editor, mounted } = await opened();
			test.external(
				body(para("One fine day"), para("Two, says the agent"), para("Three")),
				window.parent,
				"tedi",
			);
			await vi.waitFor(() =>
				expect(statusText(root)).toContain("An agent changed this document."),
			);
			const before = saves(test);
			click(root, "Undo agent change");
			expect(texts(editor)).toEqual(["One fine day", "Two", "Three"]);
			expect(statusText(root)).toBe("Agent change undone.");
			await mounted.save();
			// The undo is one more saved change; nothing is removed from history.
			expect(saves(test)).toBe(before + 1);
			expect(
				test
					.persisted()
					.richText!.content.map((node) => node.content![0]!.text),
			).toEqual(["One fine day", "Two", "Three"]);
			// It was the person's own edit: their undo brings the agent's work back.
			editor.commands.undo();
			expect(texts(editor)[1]).toBe("Two, says the agent");
		});
		it("undoes several quick agent saves as one, and keeps what the person wrote since", async () => {
			const { test, root, editor } = await opened();
			test.external(
				body(para("One fine day"), para("Two!"), para("Three")),
				window.parent,
				"tedi",
			);
			await vi.waitFor(() => expect(editor.getText()).toContain("Two!"));
			test.external(
				body(para("One fine day"), para("Two!"), para("Three!")),
				window.parent,
				"tedi",
			);
			await vi.waitFor(() => expect(editor.getText()).toContain("Three!"));
			click(root, "Undo agent change");
			expect(texts(editor)).toEqual(["One fine day", "Two", "Three"]);
		});
		it("stops offering once the person edits, and never offers for another person's change", async () => {
			const { test, root, editor } = await opened();
			test.external(
				body(para("One fine day"), para("Two"), para("Three, agent")),
				window.parent,
				"tedi",
			);
			await vi.waitFor(() =>
				expect(find(root, "Undo agent change")).toBeDefined(),
			);
			editor.commands.insertContentAt(1, "Mine. ");
			expect(find(root, "Undo agent change")).toBeUndefined();
			// Their own undo now undoes their own typing, not the agent.
			press(editor.view.dom, { key: "z", ctrlKey: true });
			expect(texts(editor)[2]).toBe("Three, agent");
			test.external(
				body(para("One fine day"), para("Two"), para("Three, person")),
			);
			await vi.waitFor(() => expect(editor.getText()).toContain("person"));
			expect(find(root, "Undo agent change")).toBeUndefined();
			expect(lit(root)).toEqual(["words:person@0ms"]);
		});
		it("lets the offer go after half a minute and offers nothing to a reader", async () => {
			const { test, root, editor } = await opened();
			fakeClock();
			test.external(
				body(para("One fine day"), para("Two"), para("Agent")),
				window.parent,
				"tedi",
			);
			await vi.waitFor(() =>
				expect(find(root, "Undo agent change")).toBeDefined(),
			);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(statusText(root)).toBe("");
			expect(editor.getText()).toContain("Agent");
			vi.useRealTimers();
			const reader = fixture("use"),
				view = await reader.mount();
			reader.external(body(para("For readers")), window.parent, "tedi");
			await vi.waitFor(() =>
				expect(view.editor.getText()).toContain("For readers"),
			);
			expect(lit(view.root)).toHaveLength(1);
			expect(statusText(view.root)).toBe("");
		});
	});
	describe("color, tables and shortcuts", () => {
		it("stores palette choices by name and migrates legacy colors on save", async () => {
			const test = fixture();
			const content = test.persisted();
			content.richText.content[1]!.content![0]!.marks = [
				{ type: "textStyle", attrs: { color: "#9065B0" } },
				{ type: "highlight", attrs: { color: "#fbefc4" } },
			];
			test.content(content);
			const { root, editor, mounted } = await test.mount();
			expect(
				root.querySelector('[data-color="palette:purple"] mark')?.textContent,
			).toBe("Keep formatting");
			expect(saves(test)).toBe(0);
			editor.commands.setTextSelection({ from: 1, to: 9 });
			click(root, "Color");
			expect(root.querySelector(".doc-colors")!.hasAttribute("hidden")).toBe(
				false,
			);
			click(root, "Text Red");
			click(root, "Color");
			click(root, "Highlight Yellow");
			await mounted.save();
			const paragraphs = test.persisted().richText.content;
			expect(paragraphs[0]!.content![0]!.marks).toEqual(
				expect.arrayContaining([
					{
						type: "textStyle",
						attrs: expect.objectContaining({ color: "palette:red" }),
					},
					{ type: "highlight", attrs: { color: "palette:yellow" } },
				]),
			);
			expect(paragraphs[1]!.content![0]!.marks).toEqual(
				expect.arrayContaining([
					{
						type: "textStyle",
						attrs: expect.objectContaining({ color: "palette:purple" }),
					},
					{ type: "highlight", attrs: { color: "palette:yellow" } },
				]),
			);
			expect(root.querySelector(".doc-colors")!.hasAttribute("hidden")).toBe(
				true,
			);
		});
		it("adds and removes table rows and columns from the pills on the cell under the pointer", async () => {
			const { root, editor } = await fixture().mount();
			editor
				.chain()
				.focus("end")
				.insertTable({ rows: 2, cols: 2, withHeaderRow: true })
				.run();
			type Node = { type?: string; content?: Node[] };
			const table = () =>
				(editor.getJSON() as Node).content!.find(
					(node) => node.type === "table",
				)!;
			const shape = () => [
				table().content!.length,
				table().content![0]!.content!.length,
			];
			const hover = (selector: string) =>
				root
					.querySelectorAll<HTMLElement>(selector)
					[root.querySelectorAll(selector).length - 1]!.dispatchEvent(
						new MouseEvent("mousemove", { bubbles: true }),
					);
			const choose = (pill: string, label: string) => {
				root.querySelector<HTMLButtonElement>(pill)!.click();
				[...root.querySelectorAll<HTMLButtonElement>(".doc-table-menu button")]
					.find((node) => node.textContent === label)!
					.click();
			};
			hover(".tiptap td");
			expect(
				root.querySelector<HTMLElement>(".doc-table-pill.col")!.hidden,
			).toBe(false);
			choose(".doc-table-pill.row", "Insert above");
			hover(".tiptap td");
			choose(".doc-table-pill.col", "Insert left");
			expect(shape()).toEqual([3, 3]);
			hover(".tiptap td");
			choose(".doc-table-pill.row", "Delete row");
			hover(".tiptap td");
			choose(".doc-table-pill.col", "Delete column");
			expect(shape()).toEqual([2, 2]);
			// The "+" bars add a row or column at the end.
			hover(".tiptap td");
			root.querySelector<HTMLButtonElement>(".doc-table-add.row")!.click();
			expect(shape()).toEqual([3, 2]);
			// The header row's menu offers the header toggle.
			hover(".tiptap th");
			root.querySelector<HTMLButtonElement>(".doc-table-pill.row")!.click();
			const labels = [
				...root.querySelectorAll<HTMLButtonElement>(".doc-table-menu button"),
			].map((node) => node.textContent);
			expect(labels).toEqual([
				"Insert below",
				"✓ Header row",
				"Delete header row",
			]);
		});
		it("duplicates the block the caret is in with Cmd or Ctrl+D", async () => {
			const { editor } = await fixture().mount();
			editor.commands.focus("end");
			const last = editor.state.doc.lastChild!.textContent;
			const blocks = editor.state.doc.childCount;
			press(editor.view.dom, { key: "d", metaKey: true });
			expect(editor.state.doc.childCount).toBe(blocks + 1);
			expect(editor.state.doc.lastChild!.textContent).toBe(last);
		});
		it("lists the keyboard shortcuts on Cmd or Ctrl+/", async () => {
			const { root, editor } = await fixture().mount();
			press(editor.view.dom, { key: "/", metaKey: true });
			const sheet = root.querySelector<HTMLElement>(".doc-keys")!;
			expect(sheet.hidden).toBe(false);
			expect(sheet.textContent).toContain(
				"Press / on a blank line to choose a block.",
			);
			expect(sheet.textContent).toContain("Shift blocks up · down");
			press(editor.view.dom, { key: "Escape" });
			expect(sheet.hidden).toBe(true);
		});
	});
	describe("insert list on /", () => {
		const options = (root: HTMLElement) =>
			[
				...root.querySelectorAll(
					'.doc-slash:not([hidden]) [role="option"] .doc-mi',
				),
			].map((node) => node.textContent);
		const picked = (root: HTMLElement) =>
			root.querySelector('.doc-slash [aria-selected="true"] .doc-mi')
				?.textContent;
		/** Start an empty line at the end of the document and type on it. */
		const emptyLine = (editor: Editor, text = "") => {
			editor
				.chain()
				.insertContentAt(editor.state.doc.content.size, { type: "paragraph" })
				.focus("end")
				.run();
			if (text) editor.commands.insertContent(text);
		};
		it("opens on /, filters by label then keywords and inserts with the keyboard", async () => {
			const { root, editor } = await fixture().mount();
			emptyLine(editor, "/");
			expect(options(root)).toEqual([
				"Text",
				"Heading 1",
				"Heading 2",
				"Heading 3",
				"Bulleted list",
				"Numbered list",
				"To-do list",
				"Quote",
				"Code block",
				"Divider",
				"Image",
				"Workspace file",
				"Table",
			]);
			expect(picked(root)).toBe("Text");
			press(editor.view.dom, { key: "ArrowDown" });
			expect(picked(root)).toBe("Heading 1");
			press(editor.view.dom, { key: "ArrowUp" });
			press(editor.view.dom, { key: "ArrowUp" });
			expect(picked(root)).toBe("Table");
			editor.commands.insertContent("to");
			// Label first, then anything in the label or its keywords.
			expect(options(root)).toEqual(["To-do list", "Divider", "Image"]);
			expect(picked(root)).toBe("To-do list");
			const enter = new KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			});
			editor.view.dom.dispatchEvent(enter);
			expect(enter.defaultPrevented).toBe(true);
			expect(options(root)).toEqual([]);
			const json = JSON.stringify(editor.getJSON());
			expect(json).toContain('"type":"taskList"');
			expect(json).not.toContain("/to");
		});
		it("saves a picked workspace file by reference and restores its block on reopen", async () => {
			const test = fixture();
			const { editor, mounted } = await test.mount();
			emptyLine(editor, "/workspace file");
			press(editor.view.dom, { key: "Enter" });
			await vi.waitFor(() =>
				expect(editor.getJSON().content).toContainEqual({
					type: "workspaceFile",
					attrs: file,
				}),
			);
			await mounted.save(false);
			expect(test.persisted().blocks).toContainEqual({
				type: "workspaceFile",
				...file,
			});
			const reopened = await test.mount();
			expect(
				reopened.root
					.querySelector("[data-doc-workspace-file]")
					?.getAttribute("data-resource-id"),
			).toBe(file.resourceId);
		});
		it("inserts each kind of block in place of the typed text, and opens after a space", async () => {
			const { root, editor } = await fixture().mount();
			for (const [typed, type] of [
				["/heading 2", "heading"],
				["/numbered", "orderedList"],
				["/table", "table"],
				["/divider", "horizontalRule"],
			] as const) {
				emptyLine(editor, typed);
				expect(options(root)[0]).toBeDefined();
				press(editor.view.dom, { key: "Enter" });
				const json = JSON.stringify(editor.getJSON());
				expect(json).toContain(`"type":"${type}"`);
				expect(json).not.toContain(typed);
			}
			emptyLine(editor, "Notes /quo");
			expect(options(root)).toEqual(["Quote"]);
			emptyLine(editor, "/zzz");
			expect(root.querySelector(".doc-slash")!.textContent).toBe(
				"No blocks found",
			);
		});
		it("stays closed after Escape, in the middle of a line and when nothing matches", async () => {
			const { root, editor } = await fixture().mount();
			emptyLine(editor, "/");
			press(editor.view.dom, { key: "Escape" });
			expect(options(root)).toEqual([]);
			editor.commands.insertContent("h");
			expect(options(root)).toEqual([]);
			expect(editor.state.doc.lastChild!.textContent).toBe("/h");
			emptyLine(editor, "/zzz");
			expect(options(root)).toEqual([]);
			emptyLine(editor, "and/or");
			expect(options(root)).toEqual([]);
			editor.commands.setTextSelection(3);
			editor.commands.insertContent("/");
			expect(options(root)).toEqual([]);
		});
		it("chooses with a click and offers nothing to someone who can only read", async () => {
			const { root, editor } = await fixture().mount();
			emptyLine(editor, "/");
			click(root, "Divider");
			expect(JSON.stringify(editor.getJSON())).toContain("horizontalRule");
			expect(options(root)).toEqual([]);
			const reader = await fixture("view").mount();
			expect(
				reader.root.querySelector(".doc-slash")!.hasAttribute("hidden"),
			).toBe(true);
		});
	});
	it("downloads Markdown that keeps formatting and embeds stored pictures", async () => {
		const test = fixture();
		const answer = test.calls.getMockImplementation()!;
		test.calls.mockImplementation(async (method, args) =>
			method === "outputs.image"
				? { dataUrl: "data:image/png;base64,AAAA" }
				: answer(method, args),
		);
		const { root, editor } = await test.mount();
		editor.commands.insertContentAt(editor.state.doc.content.size, {
			type: "image",
			attrs: { src: "tedix-asset:chart", alt: "Chart" },
		});
		click(root, "Export as Markdown");
		await vi.waitFor(() =>
			expect(test.calls).toHaveBeenCalledWith("app.download", {
				filename: "Project plan.md",
				mimeType: "text/markdown",
				text: "Original\n\n**Keep formatting**\n\n![Chart](data:image/png;base64,AAAA)\n",
			}),
		);
		await vi.waitFor(() =>
			expect(statusText(root)).toContain("Exported as Markdown."),
		);
	});
	it("stores typeface and width with the document and restores their layout", async () => {
		const test = fixture();
		const { root, mounted } = await test.mount();
		click(root, "Typeface & width");
		root.querySelector<HTMLButtonElement>('[data-typeface="serif"]')!.click();
		click(root, "Full width");
		expect(root.querySelector<HTMLElement>(".doc-page")!.dataset).toMatchObject(
			{
				typeface: "serif",
				wide: "true",
			},
		);
		await mounted.save();
		expect(test.persisted().appearance).toEqual({
			typeface: "serif",
			wide: true,
		});
	});
	it("saves appearance changes made while a previous save is in flight", async () => {
		fakeClock();
		const test = fixture();
		const answer = test.calls.getMockImplementation()!;
		let releaseFirstSave: (() => void) | undefined;
		let saves = 0;
		test.calls.mockImplementation(async (method, args) => {
			if (method === "outputs.patch" && ++saves === 1) {
				await new Promise<void>((resolve) => {
					releaseFirstSave = resolve;
				});
			}
			return answer(method, args);
		});
		const { root, mounted } = await test.mount();
		click(root, "Typeface & width");
		root.querySelector<HTMLButtonElement>('[data-typeface="serif"]')!.click();
		await vi.advanceTimersByTimeAsync(220);
		expect(releaseFirstSave).toBeTypeOf("function");

		click(root, "Full width");
		releaseFirstSave!();
		await Promise.resolve();
		await Promise.resolve();
		expect(mounted.dirty).toBe(true);

		await vi.advanceTimersByTimeAsync(220);
		await vi.waitFor(() =>
			expect(test.persisted().appearance).toEqual({
				typeface: "serif",
				wide: true,
			}),
		);
	});
	it("builds the margin outline after 400ms and hides it without side room", async () => {
		fakeClock();
		const test = fixture();
		const richText: OsRichTextDocument = {
			type: "doc",
			content: [
				{
					type: "heading",
					attrs: { level: 1 },
					content: [{ type: "text", text: "Plan" }],
				},
				{ type: "paragraph", content: [{ type: "text", text: "Body" }] },
				{
					type: "heading",
					attrs: { level: 2 },
					content: [{ type: "text", text: "Work" }],
				},
				{
					type: "heading",
					attrs: { level: 3 },
					content: [{ type: "text", text: "Proof" }],
				},
			],
		};
		test.content({
			kind: "document",
			blocks: blocksFromRichText(richText),
			richText,
		});
		const { root } = await test.mount();
		const page = root.querySelector<HTMLElement>(".doc-page")!;
		vi.spyOn(page, "getBoundingClientRect").mockReturnValue({
			left: 100,
			right: 700,
			top: 40,
			bottom: 900,
			width: 600,
			height: 860,
			x: 100,
			y: 40,
			toJSON: () => ({}),
		});
		await vi.advanceTimersByTimeAsync(400);
		const outline = root.querySelector<HTMLElement>(".doc-outline")!;
		expect(outline.hidden).toBe(false);
		expect(
			[...outline.querySelectorAll("button")].map((node) =>
				node.getAttribute("aria-label"),
			),
		).toEqual(["Plan", "Work", "Proof"]);
		expect(
			[...outline.querySelectorAll<HTMLElement>("i")].map((node) =>
				node.style.getPropertyValue("--dash"),
			),
		).toEqual(["16px", "11px", "7px"]);
		vi.spyOn(page, "getBoundingClientRect").mockReturnValue({
			left: 100,
			right: innerWidth - 100,
			top: 40,
			bottom: 900,
			width: innerWidth - 200,
			height: 860,
			x: 100,
			y: 40,
			toJSON: () => ({}),
		});
		window.dispatchEvent(new Event("resize"));
		await vi.advanceTimersByTimeAsync(400);
		expect(outline.hidden).toBe(true);
	});
	it("puts the temporary agent caret at the end of the latest agent change", async () => {
		const test = fixture();
		const { root } = await test.mount();
		test.external("Changed by agent", window.parent, "tedi");
		const caret = root.querySelector<HTMLElement>(".doc-agent-caret")!;
		await vi.waitFor(() => expect(caret.classList.contains("on")).toBe(true));
		expect(Number.parseFloat(caret.style.height)).toBeGreaterThanOrEqual(8);
		expect(caret.getAttribute("aria-hidden")).toBe("true");
	});
});
