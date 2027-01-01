import { blocks } from "./doc-blocks";
import { cleanPastedHtml, pastedPictures } from "./doc-paste";
import {
	indentBlocks,
	insertPageBreak,
	tableFromTypedLine,
} from "./doc-insert";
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
const cleanups = new Set<() => void>();
afterEach(() => {
	for (const cleanup of cleanups) cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const paragraph = (text: string) => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});
const formattedParagraph = {
	type: "paragraph",
	attrs: { textAlign: "right", indent: 2 },
	content: [
		{ type: "text", text: "Keep formatting", marks: [{ type: "bold" }] },
	],
};
function documentContent(
	nodes: OsRichTextDocument["content"],
): DocumentContent {
	const richText: OsRichTextDocument = { type: "doc", content: nodes };
	return {
		kind: "document",
		richText,
		blocks: blocksFromRichText(richText),
		file,
	};
}

function fixture({
	role = "owner",
	nodes = [paragraph("Original"), formattedParagraph],
	kept,
}: {
	role?: string;
	nodes?: OsRichTextDocument["content"];
	/** Text an earlier visit left unsaved. */
	kept?: string;
} = {}) {
	let revision = 4;
	let content = documentContent(nodes);
	let denied = false;
	let refusal: string | undefined;
	let gate: Promise<void> | undefined;
	let readGate: Promise<void> | undefined;
	let retained: { revision: number; content: DocumentContent } | null =
		kept === undefined
			? null
			: { revision, content: documentContent([paragraph(kept)]) };
	const stored = new Map<number, DocumentContent>();
	const output = {
		id: outputId,
		title: "Project plan",
		workspaceId,
		kind: "document",
	};
	const calls = vi.fn(
		async (method: string, args?: unknown): Promise<unknown> => {
			const input = args as {
				revision: number;
				baseRevision: number;
				sinceRevision: number;
				patch: OutputPatch;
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
				throw Object.assign(new Error("Source denied"), { code: "FORBIDDEN" });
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
			if (method === "app.download") return { filename: "Doc.md" };
			if (method === "app.exportOutput") return { filename: "Doc.docx" };
			if (method === "doc.openTaskDraft") return null;
			if (method === "outputs.patch") {
				if (refusal) throw Object.assign(new Error(refusal), { code: refusal });
				await gate;
				if (input.baseRevision !== revision)
					throw Object.assign(new Error("Output revision changed"), {
						code: "revision_conflict",
					});
				content = applyOutputPatch(content, input.patch, {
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
				const since = stored.get(input.sinceRevision);
				return {
					output,
					revision: { revision, createdByKind: "user" },
					patch: since ? diffOutputContent(since, content) : null,
					...(since ? {} : { content: structuredClone(content) }),
				};
			}
			if (method !== "outputs.readRevision")
				throw new Error(`Unexpected bridge call: ${method}`);
			stored.set(revision, content);
			const requested = input.revision ?? revision;
			const saved = stored.get(requested);
			if (!saved) throw new Error("That version is no longer available");
			// The answer is what was stored when the read got there.
			const answer = {
				output,
				revision: { revision: requested, content: structuredClone(saved) },
			};
			await readGate;
			return answer;
		},
	);
	let navigate: ((anchor: string) => void) | undefined;
	const bridge = {
		call: calls,
		onNavigate: async (handler: (anchor: string) => void) => {
			navigate = handler;
		},
	} as DocClientBridge;
	const mount = async () => {
		const root = document.createElement("div");
		root.id = "app";
		document.body.append(root);
		const mounted = await mountDocClient(root, bridge);
		const close = () => {
			cleanups.delete(close);
			mounted.destroy();
			root.remove();
		};
		cleanups.add(close);
		return { root, mounted, editor: mounted.editor!, close };
	};
	return {
		calls,
		mount,
		navigate: (anchor: string) => navigate?.(anchor),
		savedText: () =>
			content.richText!.content.map((node) =>
				node.content?.map((child) => child.text).join(""),
			),
		retained: () => structuredClone(retained),
		deny: () => {
			denied = true;
		},
		refuseSaves: (code?: string) => {
			refusal = code;
		},
		/** Hold the next whole reads open until the returned function is called. */
		holdReads() {
			let open = () => {};
			readGate = new Promise<void>((resolve) => {
				open = resolve;
			});
			return () => {
				readGate = undefined;
				open();
			};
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
		external(
			first: string | OsRichTextDocument["content"],
			source: MessageEventSource | null = window.parent,
		) {
			revision++;
			content = documentContent(
				typeof first === "string"
					? [paragraph(first), formattedParagraph]
					: first,
			);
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
	root.querySelector(".editor-save-status")!.textContent;

describe("portable rich Doc client", () => {
	it("prepares one to-do or its whole nested list only on request", async () => {
		const checklistItem = (text: string, checked = false) => ({
			type: "taskItem",
			attrs: { checked },
			content: [paragraph(text)],
		});
		const test = fixture({
			role: "build",
			nodes: [
				paragraph("Launch"),
				{
					type: "taskList",
					content: [
						{
							...checklistItem("Order packaging", true),
							content: [
								paragraph("Order packaging"),
								{ type: "taskList", content: [checklistItem("Check samples")] },
							],
						},
						checklistItem("Book shipping"),
					],
				},
			],
		});
		const { root, editor } = await test.mount();
		const draftCalls = () =>
			test.calls.mock.calls.filter(
				([method]) => method === "doc.openTaskDraft",
			);
		const action = find(root, "Create task from to-do")!;
		expect(action.disabled).toBe(true);
		const batch = find(root, "Create tasks from table or list")!;
		expect(batch.disabled).toBe(true);
		root.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
		expect(draftCalls()).toEqual([]);

		const positions = new Map<string, number>();
		editor.state.doc.descendants((node, position) => {
			if (node.text) positions.set(node.text, position);
		});
		const first = positions.get("Order packaging")!;
		editor.commands.setTextSelection({
			from: first,
			to: positions.get("Book shipping")! + 4,
		});
		expect(action.disabled).toBe(true);
		editor.commands.setTextSelection(first + 3);
		await vi.waitFor(() => expect(action.disabled).toBe(false));
		expect(draftCalls()).toEqual([]);
		find(root, "More")!.click();
		action.click();
		expect(draftCalls()).toEqual([
			["doc.openTaskDraft", { title: "Order packaging" }],
		]);
		await vi.waitFor(() => expect(batch.disabled).toBe(false));
		find(root, "More")!.click();
		batch.click();
		expect(draftCalls().at(-1)).toEqual([
			"doc.openTaskDraft",
			{
				rows: [
					{ title: "Order packaging" },
					{ title: "Check samples" },
					{ title: "Book shipping" },
				],
			},
		]);
	});

	it("prepares task rows by their document headers, keeping open owners", async () => {
		const row = (cells: string[], type = "tableCell") => ({
			type: "tableRow",
			content: cells.map((text) => ({
				type,
				content: [text ? paragraph(text) : { type: "paragraph" }],
			})),
		});
		const test = fixture({
			role: "build",
			nodes: [
				{
					type: "table",
					content: [
						row(["Due", "Task", "Owner"], "tableHeader"),
						row(["2027-01-21", "Reserve hall", "Maya Chen"]),
						row(["2027-01-22", "Invite artists", ""]),
					],
				},
			],
		});
		const { root, editor } = await test.mount();
		let reserve = 0;
		editor.state.doc.descendants((node, position) => {
			if (node.text === "Reserve hall") reserve = position;
		});
		expect(reserve).toBeGreaterThan(0);
		editor.commands.setTextSelection(reserve);
		const batch = find(root, "Create tasks from table or list")!;
		await vi.waitFor(() => expect(batch.disabled).toBe(false));
		find(root, "More")!.click();
		batch.click();
		expect(test.calls).toHaveBeenCalledWith("doc.openTaskDraft", {
			rows: [
				{ title: "Reserve hall", owner: "Maya Chen", due: "2027-01-21" },
				{ title: "Invite artists", owner: "", due: "2027-01-22" },
			],
		});
	});

	it("reveals a late block only in the saved revision the search matched", async () => {
		const target = "Lighthouse at the end";
		const doc = fixture({
			nodes: [
				...Array.from({ length: 60 }, () => paragraph("Filler paragraph")),
				paragraph(target),
			],
		});
		const { root } = await doc.mount();
		doc.navigate(`${outputId}:4:60`);
		expect(root.querySelector("[data-output-search-match]")?.textContent).toBe(
			target,
		);
		doc.navigate(`${outputId}:3:60`);
		expect(root.querySelector("[data-output-search-match]")).toBeNull();
	});

	it("moves a heading with everything under it and leaves nothing behind", async () => {
		const heading = (level: number, text: string) => ({
			type: "heading",
			attrs: { level },
			content: [{ type: "text", text }],
		});
		const { editor } = await fixture({
			nodes: [
				heading(1, "Plan"),
				heading(2, "A"),
				paragraph("a"),
				heading(3, "A1"),
				paragraph("a1"),
				heading(2, "B"),
				paragraph("b"),
				heading(1, "End"),
			],
		}).mount();
		const order = () =>
			editor.state.doc.content.content
				.map((node) => node.textContent)
				.join(" ")
				.trim();
		expect(blocks.moveSection(editor, 1, 1)).toBe(true);
		expect(order()).toBe("Plan B b A a A1 a1 End");
		// The last section of its level stays inside the heading above it.
		expect(blocks.moveSection(editor, 3, 1)).toBe(false);
		expect(blocks.moveSection(editor, 3, -1)).toBe(true);
		expect(order()).toBe("Plan A a A1 a1 B b End");
	});

	it("turns lists pasted from Word into lists", () => {
		const line = (level: number, marker: string, text: string) =>
			`<p style='margin-left:36pt;mso-list:l0 level${level} lfo1'><![if !supportLists]><span style='mso-list:Ignore'>${marker}<span>&nbsp; </span></span><![endif]>${text}</p>`;
		expect(
			cleanPastedHtml(
				`<p>Before</p>${line(1, "·", "One")}\n${line(2, "o", "Under one")}${line(1, "·", "<b>Two</b>")}${line(1, "1.", "First")}<p>After</p>`,
			).replace(/<!--.*?-->/g, ""),
		).toBe(
			"<p>Before</p><ul><li>One<ul><li>Under one</li></ul></li><li><b>Two</b></li></ul>\n<ol><li>First</li></ol><p>After</p>",
		);
	});

	it("keeps the words when Word also puts a picture on the clipboard", () => {
		const picture = new File(["x"], "image.png", { type: "image/png" });
		const clipboard = (html: string) =>
			({
				files: [picture],
				getData: (type: string) => (type === "text/html" ? html : ""),
			}) as unknown as DataTransfer;
		expect(pastedPictures(clipboard("<p>Offer</p>"))).toEqual([]);
		expect(
			pastedPictures(clipboard('<img src="https://a.example/x">')),
		).toEqual([picture]);
	});

	it("starts a page, makes a typed table and replaces every match in one step to undo", async () => {
		const { editor, root } = await fixture({
			nodes: [
				paragraph("harbour and Harbour"),
				paragraph("| Item | Cost |"),
				paragraph("Last"),
			],
		}).mount();
		editor.commands.setTextSelection(8);
		insertPageBreak(editor);
		const names = () =>
			editor.state.doc.content.content.map((n) => n.type.name);
		expect(names().slice(0, 3)).toEqual([
			"paragraph",
			"pageBreak",
			"paragraph",
		]);
		expect(editor.state.doc.child(0).textContent).toBe("harbour");
		const line = editor.state.doc.resolve(
			[0, 1, 2, 3].reduce(
				(at, i) => at + editor.state.doc.child(i).nodeSize,
				0,
			) - 1,
		);
		editor.commands.setTextSelection(line.pos);
		expect(tableFromTypedLine(editor)).toBe(true);
		expect(names()[3]).toBe("table");
		editor.commands.insertContent("Rope");
		expect(editor.state.doc.child(3).textContent).toBe("ItemCostRope");
		editor.commands.setTextSelection(2);
		indentBlocks(editor, 1);
		expect(editor.state.doc.child(0).attrs.indent).toBe(1);

		const before = editor.getText();
		editor.view.dom.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "h",
				metaKey: true,
				shiftKey: true,
				bubbles: true,
			}),
		);
		const [find, replacement] =
			root.querySelectorAll<HTMLInputElement>(".doc-find input");
		find!.value = "harbour";
		find!.dispatchEvent(new Event("input"));
		expect(root.querySelector(".doc-find span")?.textContent).toBe("1 of 2");
		replacement!.value = "port";
		[...root.querySelectorAll<HTMLButtonElement>(".doc-find button")]
			.find((node) => node.textContent === "Replace all")!
			.click();
		expect(editor.getText()).toBe(before.replace(/harbour/gi, "port"));
		editor.commands.undo();
		expect(editor.getText()).toBe(before);
	});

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
		more.click();
		expect(block.hidden).toBe(true);
		expect(menu.hidden).toBe(false);
		const firstItem = [...menu.querySelectorAll("button")].find(
			(button) => !button.disabled,
		)!;
		firstItem.focus();
		expect(document.activeElement).toBe(firstItem);
		const initialLeft = menu.style.left;
		vi.spyOn(more, "getBoundingClientRect").mockReturnValue(
			new DOMRect(100, 0, 30, 30),
		);
		window.dispatchEvent(new Event("resize"));
		expect(menu.hidden).toBe(false);
		expect(menu.style.left).not.toBe(initialLeft);
		expect(document.activeElement).toBe(firstItem);
		press(firstItem, { key: "Escape" });
		expect(menu.hidden).toBe(true);
		expect(document.activeElement).toBe(more);
	});

	it("applies toolbar and More formatting to the editor after it loads", async () => {
		const { root, editor } = await fixture().mount();
		editor.commands.setTextSelection({ from: 1, to: 9 });
		const bold = find(root, "Bold")!;
		bold.click();
		expect(editor.isActive("bold")).toBe(true);
		await vi.waitFor(() => {
			expect(bold.getAttribute("aria-pressed")).toBe("true");
		});

		const style = root.querySelector<HTMLSelectElement>(
			'select[aria-label="Block style"]',
		)!;
		style.value = "2";
		style.dispatchEvent(new Event("change"));
		expect(editor.isActive("heading", { level: 2 })).toBe(true);

		find(root, "More")!.click();
		find(root, "Align center")!.click();
		expect(editor.isActive({ textAlign: "center" })).toBe(true);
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
		const hover = (cell: HTMLElement) =>
			cell.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));

		hover(root.querySelector("td")!);
		expect(addRow.hidden).toBe(false);
		rowPill.click();
		find(root, "Delete row")!.click();
		expect(addRow.hidden).toBe(true);
		addRow.click();
		expect(
			[...root.querySelectorAll("td")].map((cell) => cell.textContent),
		).toEqual(["Keep me"]);

		hover(root.querySelector("td")!);
		addRow.click();
		expect(root.querySelectorAll("tr")).toHaveLength(2);
	});

	it("opens Insert from the toolbar without editing until a block is chosen", async () => {
		const { root, editor } = await fixture().mount();
		const trigger = find(root, "Insert")!;
		const slash = root.querySelector<HTMLElement>(".doc-slash")!;
		const original = editor.getJSON();
		const originalText = editor.state.doc.textContent;
		await vi.waitFor(() => expect(trigger.disabled).toBe(false));

		trigger.click();
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		expect(document.activeElement).toBe(slash);
		expect(slash.lastElementChild?.querySelector(".doc-mi")?.textContent).toBe(
			"Workspace file",
		);
		editor.view.dispatch(editor.state.tr);
		expect(slash.hidden).toBe(false);
		press(slash, { key: "Escape" });
		expect(document.activeElement).toBe(trigger);
		expect(slash.hidden).toBe(true);
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		expect(editor.getJSON()).toEqual(original);

		trigger.click();
		press(slash, { key: "ArrowDown" });
		press(slash, { key: "Enter" });
		expect(editor.isActive("taskList")).toBe(true);
		expect(editor.state.doc.textContent).toBe(originalText);
		expect(slash.hidden).toBe(true);
	});

	it("keeps a dismissed slash menu closed on transactions at the same slash", async () => {
		const { root, editor } = await fixture().mount();
		const slash = root.querySelector<HTMLElement>(".doc-slash")!;
		editor.commands.insertContent("/");
		expect(slash.hidden).toBe(false);
		press(editor.view.dom, { key: "Escape" });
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
		expect(saveStatus(root)).toBe("Saving…");
		const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
		window.dispatchEvent(new Event("offline"));
		expect(saveStatus(root)).toBe("Offline, saves later");
		online.mockReturnValue(true);
		window.dispatchEvent(new Event("online"));
		editor.commands.insertContentAt(1, "Second ");
		const next = mounted.save();
		void mounted.save();
		await vi.advanceTimersByTimeAsync(0);
		expect(saves(test)).toBe(1);
		release();
		await saving;
		expect(editor.getText()).toContain("Second First Original");
		await next;
		expect(saves(test)).toBe(2);
		expect(test.savedText()[0]).toBe("Second First Original");
		expect(saveStatus(root)).toBe("Saved");
	});
	it("saves when the tab is hidden and on the save shortcut", async () => {
		const test = fixture(),
			{ editor } = await test.mount();
		fakeClock();
		editor.commands.insertContentAt(1, "Leaving ");
		window.dispatchEvent(new Event("pagehide"));
		await vi.advanceTimersByTimeAsync(0);
		expect(test.savedText()[0]).toBe("Leaving Original");
		editor.commands.insertContentAt(1, "Shortcut ");
		press(editor.view.dom, { key: "s", metaKey: true });
		await vi.advanceTimersByTimeAsync(0);
		expect(test.savedText()[0]).toBe("Shortcut Leaving Original");
	});
	it("reports a rejecting save and stops document export", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		fakeClock();
		editor.commands.insertContentAt(1, "Unsaved ");
		find(root, "More")!.click();
		vi.spyOn(editor.state.doc, "toJSON").mockImplementationOnce(() => {
			throw new Error("Could not read the editor");
		});
		find(root, "PDF preview")!.click();
		await vi.advanceTimersByTimeAsync(0);

		expect(statusText(root)).toBe("Could not read the editor");
		expect(test.calls).not.toHaveBeenCalledWith(
			"app.exportOutput",
			expect.anything(),
		);
	});
	it("waits for a Word export choice when suggestions are open", async () => {
		const test = fixture({
			nodes: [
				{
					type: "paragraph",
					content: [
						{ type: "text", text: "Dear customer" },
						{
							type: "text",
							text: " INTERNAL",
							marks: [
								{
									type: "suggestInsert",
									attrs: {
										by: "reviewer",
										name: "Review Person",
										at: "2026-01-01T00:00:00Z",
									},
								},
							],
						},
					],
				},
			],
		});
		const { root } = await test.mount();
		const dialog = root.querySelector<HTMLDialogElement>(".doc-export-dialog")!;
		const exports = () =>
			test.calls.mock.calls.filter(([method]) => method === "app.exportOutput");
		for (const [label, choice] of [
			["Word", "cancel"],
			["Word", "clean"],
			["Word with comments", "tracked"],
		]) {
			find(root, "More")!.click();
			find(root, label!)!.click();
			await vi.waitFor(() => expect(dialog.open).toBe(true));
			const count = exports().length;
			dialog.querySelector<HTMLButtonElement>(`[value=${choice}]`)!.click();
			await vi.waitFor(() => {
				expect(dialog.open).toBe(false);
				expect(exports()).toHaveLength(count + (choice === "cancel" ? 0 : 1));
			});
		}
		expect(exports().map(([, args]) => args)).toEqual([
			expect.objectContaining({ format: "docx", includeSuggestions: false }),
			expect.objectContaining({
				format: "docx",
				includeComments: true,
				includeSuggestions: true,
			}),
		]);
	});
	it("restores a tab draft and saves it with what someone else saved meanwhile", async () => {
		const test = fixture(),
			first = await test.mount();
		fakeClock();
		test.refuseSaves("Network unreachable");
		first.editor.commands.insertContentAt(1, "My draft ");
		await vi.advanceTimersByTimeAsync(1000);
		first.close();
		test.refuseSaves();
		test.external("Newer saved version");
		const second = await test.mount();
		expect(second.editor.getText()).toContain("My draft");
		await second.mounted.save();
		expect(test.savedText()[0]).toBe("My draft Newer saved version");
		expect(test.retained()).toBeNull();
	});
	it("shows a save announced while the document is first being read", async () => {
		const test = fixture({ role: "build" });
		const release = test.holdReads();
		const mounting = test.mount();
		await vi.waitFor(() =>
			expect(test.calls.mock.calls.map(([method]) => method)).toContain(
				"outputs.readRevision",
			),
		);
		test.external("Saved while opening");
		release();
		const { editor } = await mounting;
		await vi.waitFor(() =>
			expect(editor.getText()).toContain("Saved while opening"),
		);
	});

	it("ignores updates from outside the parent and preserves the caret on refresh", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		fakeClock();
		test.external("Untrusted", null);
		await vi.advanceTimersByTimeAsync(0);
		expect(editor.getText()).toContain("Original");
		// The caret sits in the second paragraph while the first one changes.
		const caret = editor.state.doc.child(0).nodeSize + 5;
		editor.commands.setTextSelection(caret);
		test.external("New first paragraph");
		await vi.advanceTimersByTimeAsync(0);
		expect(editor.getText()).toContain("New first paragraph");
		expect(statusText(root)).toBe("");
		expect(editor.state.selection.from).toBe(
			editor.state.doc.child(0).nodeSize + 5,
		);
		expect(editor.can().undo()).toBe(false);
		expect(saves(test)).toBe(0);
	});
	it("keeps a table whole when someone else's save adds and removes rows", async () => {
		const row = (...cells: string[]) => ({
			type: "tableRow",
			content: cells.map((text) => ({
				type: "tableCell",
				content: [paragraph(text)],
			})),
		});
		const hall = row("Book the hall", "Mira", "15 January");
		const drinks = row("Order the drinks", "Jonas", "22 January");
		const posters = row("Print the posters", "No owner yet", "29 January");
		const plan = (...rows: (typeof hall)[]) => [
			paragraph("Summer fair"),
			{ type: "table", content: rows },
			paragraph("Who prints the posters?"),
		];
		const test = fixture({ nodes: plan(hall, drinks, posters) }),
			{ editor } = await test.mount();
		fakeClock();
		for (const rows of [
			[drinks, posters],
			[drinks, hall, posters],
			[posters],
		]) {
			const saved = plan(...rows);
			test.external(saved);
			await vi.advanceTimersByTimeAsync(0);
			expect(editor.state.doc.toString()).toBe(
				editor.schema.nodeFromJSON({ type: "doc", content: saved }).toString(),
			);
		}
	});
	it("hides the document and stops editing when source access is revoked", async () => {
		const test = fixture(),
			{ root, editor } = await test.mount();
		test.deny();
		test.external("No longer readable");
		await vi.waitFor(() => expect(root.textContent).toContain("Source denied"));
		expect(root.querySelector<HTMLElement>(".doc-page")!.hidden).toBe(true);
		expect(editor.isEditable).toBe(false);
	});
	it("merges after a save that lost the race to someone else's save", async () => {
		const test = fixture(),
			{ editor, mounted } = await test.mount();
		const second = editor.state.doc.child(0).nodeSize + 1;
		editor.commands.insertContentAt(second, "Mine: ");
		// Their save lands, but its notice has not arrived yet.
		test.external("Theirs", null);
		await mounted.save();
		expect(editor.getText()).toContain("Theirs");
		expect(test.savedText()).toEqual(["Theirs", "Mine: Keep formatting"]);
	});
	it("keeps both people's words when they changed the same paragraph", async () => {
		const test = fixture(),
			{ editor, mounted } = await test.mount();
		fakeClock();
		editor.commands.insertContentAt(1, "Mine ");
		test.external("Theirs");
		await vi.advanceTimersByTimeAsync(0);
		await mounted.save();
		expect(saves(test)).toBe(1);
		expect(test.savedText()[0]).toBe("Mine Theirs");
	});
	it("keeps original Markdown image links when stored pictures cannot be embedded", async () => {
		const unavailable = "tedix-asset:missing";
		const available = "tedix-asset:available";
		const embedded = "data:image/png;base64,AA==";
		const test = fixture({
			nodes: [
				{ type: "image", attrs: { src: unavailable, alt: "Missing" } },
				{ type: "image", attrs: { src: available, alt: "Available" } },
				{ type: "image", attrs: { src: unavailable, alt: "Repeated" } },
			],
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
		find(root, "Markdown")!.click();

		await vi.waitFor(() => {
			expect(statusText(root)).toContain("2 pictures couldn't be embedded");
		});
		expect(test.calls).toHaveBeenCalledWith("app.download", {
			filename: "Project plan.md",
			mimeType: "text/markdown",
			text: `![Missing](${unavailable})\n\n![Available](${embedded})\n\n![Repeated](${unavailable})\n`,
		});
	});
	it("keeps a Word copy's inline picture and page break after editing and reopening", async () => {
		const picture = {
			type: "inlineImage",
			attrs: { src: `tedix-asset:${"a".repeat(64)}`, alt: "Imported picture" },
		};
		const test = fixture({
			nodes: [
				{
					type: "paragraph",
					content: [
						{ type: "text", text: "Before", marks: [{ type: "bold" }] },
						picture,
					],
				},
				{ type: "pageBreak" },
				paragraph("Page two"),
			],
		});
		const { editor, mounted, close } = await test.mount();
		editor.commands.insertContentAt(
			editor.state.doc.content.size - 1,
			" edited",
		);
		await mounted.save();
		close();

		const reopened = await test.mount();
		expect(
			reopened.root
				.querySelector("p img[data-doc-inline-image]")
				?.getAttribute("alt"),
		).toBe("Imported picture");
		expect(reopened.root.querySelector("[data-doc-page-break]")).not.toBeNull();
		expect(reopened.root.querySelector("strong")?.textContent).toBe("Before");
		expect(reopened.editor.getText()).toContain("Page two edited");
	});
	it("writes a caption under a picture and goes on with ordinary text after it", async () => {
		const { editor, root } = await fixture({
			nodes: [
				{
					type: "image",
					attrs: { src: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" },
				},
				paragraph("After"),
			],
		}).mount();
		editor.commands.setNodeSelection(0);
		const bar = root.querySelector(".doc-picture-bar")!;
		const press = (name: string) =>
			[...bar.querySelectorAll("button")]
				.find((node) => node.getAttribute("aria-label") === name)!
				.click();
		press("Caption");
		editor.commands.insertContent("The site");
		editor.commands.setNodeSelection(0);
		press("Align center");
		press("Caption");
		editor.commands.enter();
		editor.commands.insertContent("Next");
		expect(
			editor
				.getJSON()
				.content.map(({ attrs, content }) => [
					attrs?.caption ?? null,
					attrs?.textAlign ?? null,
					(content?.[0] as { text?: string } | undefined)?.text,
				]),
		).toEqual([
			[null, "center", undefined],
			[true, "center", "The site"],
			[null, "center", "Next"],
			[null, null, "After"],
		]);
	});
	it("shows an empty field by its name, takes it whole, and never exports how it is written", async () => {
		const test = fixture({ nodes: [paragraph("Total: {{Total|number}} EUR")] });
		const { root, editor } = await test.mount();
		expect(root.querySelector(".doc-field")!.textContent).toBe("Total");
		find(root, "More")!.click();
		find(root, "Markdown")!.click();
		await vi.waitFor(() =>
			expect(statusText(root)).toContain("Still empty: Total."),
		);
		expect(
			test.calls.mock.calls.find(([method]) => method === "app.download")![1],
		).toMatchObject({ text: expect.stringContaining("Total: Total EUR") });
		editor.commands.setTextSelection(12);
		editor.view.dispatch(editor.state.tr.insertText("1,250"));
		expect(editor.getText()).toBe("Total: 1,250 EUR");
	});

	it("sets the size of chosen text only, and clears it without settling a suggestion", async () => {
		const who = { by: "mira", name: "Mira", at: "2026-01-01T00:00:00.000Z" };
		const test = fixture({
			nodes: [
				{
					type: "heading",
					attrs: { level: 1 },
					content: [{ type: "text", text: "Plan" }],
				},
				{
					type: "paragraph",
					content: [
						{ type: "text", text: "Area m2 " },
						{
							type: "text",
							text: "new",
							marks: [
								{ type: "bold" },
								{ type: "suggestInsert", attrs: who },
								{ type: "link", attrs: { href: "https://example.com" } },
							],
						},
					],
				},
			],
		});
		const { root, editor } = await test.mount();
		const field = root.querySelector<HTMLSelectElement>(".doc-size")!;
		const marks = () =>
			editor
				.getJSON()
				.content.flatMap((line) => line.content ?? [])
				.map((node) => [
					(node as { text?: string }).text,
					(node.marks ?? []).map(({ type, attrs }) =>
						type === "textStyle" ? attrs?.fontSize : type,
					),
				]);
		editor.commands.setTextSelection({ from: 13, to: 14 });
		press(editor.view.dom, { key: ".", code: "Period", metaKey: true });
		editor.commands.setTextSelection({ from: 3, to: 12 });
		field.value = "18";
		field.dispatchEvent(new Event("change"));
		editor.commands.selectAll();
		// Two sizes at once show none.
		await vi.waitFor(() => expect(field.value).toBe(""));
		expect(marks()).toEqual([
			["Pl", []],
			["an", ["24px"]],
			["Area ", ["24px"]],
			["m", []],
			["2", ["superscript"]],
			[" ", []],
			["new", expect.arrayContaining(["bold", "link", "suggestInsert"])],
		]);
		press(editor.view.dom, { key: "\\", metaKey: true });
		expect(marks()).toEqual([
			["Plan", []],
			["Area m2 ", []],
			["new", expect.not.arrayContaining(["bold"])],
		]);
		expect(marks()[2]![1]).toEqual(
			expect.arrayContaining(["link", "suggestInsert"]),
		);
	});
	it("lists the headings in a table of contents and follows them as they change", async () => {
		const heading = (text: string, attrs: object) => ({
			type: "heading",
			attrs: { ...attrs },
			content: [{ type: "text", text }],
		});
		const { editor, root } = await fixture({
			nodes: [
				heading("Offer", { level: 1, variant: "title" }),
				{ type: "tableOfContents" },
				heading("Price", { level: 1 }),
			],
		}).mount();
		const list = () =>
			[...root.querySelectorAll(".doc-contents a")].map(
				(link) => link.textContent,
			);
		expect(list()).toEqual(["Price"]);
		const { doc } = editor.state;
		const end = doc.child(0).nodeSize + 1 + doc.child(2).nodeSize - 1;
		editor.commands.insertContentAt(end, " and terms");
		expect(list()).toEqual(["Price and terms"]);
		expect(JSON.stringify(editor.getJSON())).not.toContain('"text":"Price"');
	});
	it("keeps a commented passage marked while it is typed in, moved and replaced from elsewhere", async () => {
		const heading = (text: string) => ({
			type: "heading",
			attrs: { level: 1 },
			content: [{ type: "text", text }],
		});
		const test = fixture({
			nodes: [
				heading("Budget"),
				paragraph("The budget is forty thousand euros."),
				heading("Dates"),
				paragraph("We open in March."),
			],
		});
		const answer = test.calls.getMockImplementation()!;
		const asked: Record<string, unknown>[] = [];
		test.calls.mockImplementation(async (method, args) => {
			if (method !== "doc.comments") return answer(method, args);
			asked.push(args as Record<string, unknown>);
			return null;
		});
		const { root, editor } = await test.mount();
		await vi.waitFor(() => expect(asked).toContainEqual({ action: "ready" }));
		const id = "44444444-4444-4444-8444-444444444444";
		const tell = (more: object = {}) =>
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: {
						jsonrpc: "2.0",
						method: "tedix/comments",
						params: {
							canComment: true,
							threads: [
								{
									id,
									resolved: false,
									passage: {
										text: "forty thousand euros",
										before: "Budget\nThe budget is ",
										after: ".\nDates\nWe open in March.",
										start: 21,
									},
								},
							],
							active: null,
							reveal: 0,
							writing: false,
							open: false,
							...more,
						},
					},
				}),
			);
		tell();
		const marked = () =>
			[...root.querySelectorAll(".doc-comment")]
				.map((node) => node.textContent)
				.join("");
		expect(marked()).toBe("forty thousand euros");
		expect(
			root.querySelector('[aria-label="Comments, 1 open"]'),
		).not.toBeNull();
		const at = (text: string) => {
			let found = -1;
			editor.state.doc.descendants((node, pos) => {
				const index = node.isText ? node.text!.indexOf(text) : -1;
				if (index >= 0) found = pos + index;
			});
			return found;
		};
		editor.commands.insertContentAt(at("thousand"), "five ");
		expect(marked()).toBe("forty five thousand euros");
		// A list sent again must not put it back to where it was saved.
		tell({ open: true });
		expect(marked()).toBe("forty five thousand euros");
		expect(blocks.moveSection(editor, 0, 1)).toBe(true);
		await vi.waitFor(() => expect(marked()).toBe("forty five thousand euros"));
		// Gone, then back: only the words themselves bring it back.
		const line = at("The budget");
		editor.commands.deleteRange({
			from: line,
			to: line + "The budget is forty five thousand euros.".length,
		});
		await vi.waitFor(() =>
			expect(asked.at(-1)).toEqual({ action: "placed", places: [] }),
		);
		expect(marked()).toBe("");
		// Undo takes back the edits as one step, so the first words return.
		editor.commands.undo();
		await vi.waitFor(() => expect(marked()).toBe("forty thousand euros"));

		// Comments are never part of the file that is saved or exported.
		expect(JSON.stringify(editor.getJSON())).not.toContain(id);
		editor.commands.setTextSelection({
			from: at("We open"),
			to: at("We open") + 7,
		});
		press(editor.view.dom, {
			key: "m",
			code: "KeyM",
			ctrlKey: true,
			altKey: true,
		});
		expect(asked.at(-1)).toMatchObject({
			action: "new",
			passage: {
				text: "We open",
				after: expect.stringContaining(" in March."),
			},
		});
	});
	it("lets read-only users export, without the edits from when they could still write", async () => {
		const test = fixture({
				role: "use",
				kept: "Mine",
			}),
			{ root, editor } = await test.mount();
		expect(editor.isEditable).toBe(false);
		expect(find(root, "PDF preview")).toBeDefined();
		expect(editor.getText()).toContain("Original");
		expect(test.retained()).toBeNull();
	});
	it("keeps edits after a save refusal and offers retry only for recoverable errors", async () => {
		const test = fixture(),
			{ root, editor, mounted } = await test.mount();
		fakeClock();
		test.refuseSaves("too_large");
		editor.commands.insertContentAt(1, "Large ");
		await mounted.save();
		expect(statusText(root)).toContain("over the 8 MB limit");
		expect(find(root, "Try again")).toBeUndefined();
		test.refuseSaves("host_error");
		await mounted.save();
		expect(statusText(root)).toContain("Your changes are kept here.");
		test.refuseSaves();
		find(root, "Try again")!.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(test.savedText()[0]).toBe("Large Original");
	});
});
