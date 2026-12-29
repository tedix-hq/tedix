import { documentColorCss } from "@tedix/api-contract/utils/os-document-colors";
import { duplicateDocumentBlock } from "@/lib/document-formatting";
import { fileToStoredImage } from "../lib/image-downscale";
import { parseOutputPassage } from "../lib/output-passage";
import { isReceived } from "../collab/doc-steps";
import { mountDocAppearance } from "./doc-appearance";
import { mountDocBlockHandles } from "./doc-block-handles";
import { blockSelection, blockSelectionKey, unitAt } from "./doc-blocks";
import type { DocClientBridge } from "./doc-client-types";
import {
	applyDocumentStyle,
	currentDocumentStyle,
	moveDocumentBlock,
	type Editor,
} from "./doc-engine";
import { mountDocComments } from "./doc-comments";
import { createDocExport } from "./doc-export";
import { DEFAULT_HIGHLIGHT, mountDocLayout } from "./doc-layout";
import { createDocOutline } from "./doc-outline";
import { createDocPopovers } from "./doc-popovers";
import { createDocSession } from "./doc-session";
import { createDocSlashMenu } from "./doc-slash-menu";
import { createDocTables } from "./doc-tables";
import { mountDocToolbar } from "./doc-toolbar";
import { mountDocWorkspaceFiles } from "./doc-workspace-files";
import { mountPeoplePlaces } from "./people-places";

type Context = {
	documentUrl?: string;
	workspaceId: string;
	role: string;
	settings: { slot: string };
	grants: { slot: string; operations: string[] }[];
};

export async function mountDocClient(
	root: HTMLElement,
	bridge: DocClientBridge,
) {
	const {
		style,
		get,
		appearanceMenu,
		outline,
		headingsMenu,
		agentCaret,
		saveStatus,
		status,
		page,
		toolbar,
		menu,
		slash,
		colors,
		blockMenu,
		handle,
		addButton,
		gutter,
		ghost,
		tablePicker,
		tableMenu,
		tablePills,
		drop,
		shortcuts,
		linkForm,
		linkInput,
		imageInput,
	} = mountDocLayout(root);
	const context = await bridge.call<Context>("context");
	const slot = context.settings?.slot;
	if (!slot || !context.workspaceId)
		throw new Error("Document slot is not configured");
	// Someone invited through a link to edit: their page saves changes but
	// cannot store a new picture or build a Word, PDF, HTML or PNG file.
	const visitor = context.role === "edit";
	const editable =
		(context.role === "owner" ||
			context.role === "build" ||
			context.role === "edit") &&
		!!context.grants?.some(
			(grant) =>
				grant.slot === slot && grant.operations.includes("outputs.write"),
		);

	let frame = 0;
	const buttons: {
		node: HTMLButtonElement;
		active?: () => boolean;
		can?: () => boolean;
	}[] = [];

	const reason = (error: unknown, fallback: string) =>
		error instanceof Error && error.message ? error.message : fallback;

	const session = createDocSession({
		bridge,
		slot,
		workspaceId: context.workspaceId,
		editable,
		page,
		toolbar,
		saveStatus,
		status,
		agentCaret,
		reason,
		controls,
		paint,
		showAppearance: () => showAppearance(),
		scheduleOutline: () => scheduleOutline(),
		slashSync: () => slashSync(),
		removeSkeleton: () => get(".doc-skel")?.remove(),
	});
	const {
		save,
		mark,
		say,
		undoLanded,
		beforeUnload,
		flush,
		onMessage,
		onOnline,
	} = session;
	const popovers = createDocPopovers();
	const {
		toggleHeadings,
		updateOutlineCurrent,
		scheduleOutline,
		stop: stopOutline,
	} = createDocOutline(
		{ outline, headingsMenu, toolbar, page, popovers },
		() => session.editor,
	);

	let comments: ReturnType<typeof mountDocComments> | undefined;
	let commentedEditor: Editor | undefined;
	let printedDoc: Editor["state"]["doc"] | undefined;
	let printedTypeface: string | undefined;
	// Coalesce document and toolbar updates to once per frame.
	function paint() {
		frame = 0;
		const { editor, available, destroyed } = session;
		if (destroyed) return;
		if (editor && available && !visitor && commentedEditor !== editor) {
			comments?.stop();
			commentedEditor = editor;
			comments = mountDocComments({
				bridge,
				editor,
				page,
				toolbar,
				say,
				reason,
			});
		}
		// Native browser print cannot paginate the sandboxed editor iframe.
		// Keep the host ready to print, including changes still awaiting a save.
		const doc = available ? editor?.state.doc : undefined;
		const typeface = doc ? session.draft?.appearance?.typeface : undefined;
		if (doc !== printedDoc || typeface !== printedTypeface) {
			printedDoc = doc;
			printedTypeface = typeface;
			void bridge
				.call(
					"doc.printContent",
					doc ? { richText: doc.toJSON(), typeface } : null,
				)
				.catch(() => undefined);
		}
		const on = !!editor && editable && available;
		if (editor && editor.isEditable !== on) editor.setEditable(on, false);
		for (const { node, active, can } of buttons) {
			const off = !on || (can ? !can() : false);
			if (node.disabled !== off) node.disabled = off;
			if (active) {
				const pressed = String(on && active());
				if (node.getAttribute("aria-pressed") !== pressed)
					node.setAttribute("aria-pressed", pressed);
			}
		}
		if (blockStyle) {
			blockStyle.disabled = !on;
			if (on) blockStyle.value = currentDocumentStyle(editor!);
		}
		if (paintButton && editor) {
			const text = editor.getAttributes("textStyle").color as
				| string
				| undefined;
			const highlight = editor.getAttributes("highlight").color as
				| string
				| undefined;
			paintButton.style.setProperty(
				"--paint-text",
				documentColorCss(text, "text") ?? "transparent",
			);
			paintButton.style.setProperty(
				"--paint-fill",
				documentColorCss(highlight, "highlight") ?? "transparent",
			);
		}
	}
	function controls() {
		frame ||= requestAnimationFrame(paint);
	}

	const mac = /Mac|iP(hone|ad)/.test(navigator.platform);
	const run = () => session.editor!.chain().focus();

	const { showPop, closePop, isPopOpen, pointerdown } = popovers;
	const focusEditorOnClose = (restoreFocus: boolean) => {
		if (restoreFocus) session.editor?.commands.focus();
	};
	function openLink(owner?: HTMLElement) {
		const { editor } = session;
		if (!editor?.isEditable) return;
		linkInput.value = String(editor.getAttributes("link").href ?? "");
		let left = 16,
			top = 52;
		try {
			const box = editor.view.coordsAtPos(editor.state.selection.from);
			left = box.left;
			top = box.bottom + 8;
		} catch {
			// No layout to measure: open under the toolbar.
		}
		showPop(
			{ pop: linkForm, owner, kind: "dialog", onClose: focusEditorOnClose },
			{ left, top },
		);
		linkInput.select();
	}
	async function addImage(file: File) {
		if (!session.editor?.isEditable) return;
		try {
			if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw 0;
			// Large pictures are scaled down so they stay quick to load.
			let src = await fileToStoredImage(file);
			// The picture is stored with the file; the document names it.
			src = (
				await bridge.call<{ reference: string }>("outputs.uploadImage", {
					slot,
					dataUrl: src,
				})
			).reference;
			if (!session.destroyed && session.editor.isEditable)
				run().setImage({ src, alt: file.name }).run();
		} catch (error) {
			say(reason(error, "Use a PNG, JPEG, GIF or WebP image."), true);
		}
	}
	const addList = (name: "bulletList" | "orderedList" | "taskList") =>
		run()
			.toggleList(name, name === "taskList" ? "taskItem" : "listItem")
			.run();

	const workspaceFiles = mountDocWorkspaceFiles({
		bridge,
		workspaceId: context.workspaceId,
		visitor,
		root,
		page,
		toolbar,
		run,
		say,
		get editor() {
			return session.editor;
		},
		get destroyed() {
			return session.destroyed;
		},
	});
	const { chooseWorkspaceFile, reportFileSlots } = workspaceFiles;
	const { slashSync, handleSlashKey } = createDocSlashMenu({
		get editor() {
			return session.editor;
		},
		run,
		popovers,
		addList,
		slash,
		visitor,
		imageInput,
		chooseWorkspaceFile,
	});
	const docExport = createDocExport({
		bridge,
		slot,
		visitor,
		save,
		say,
		reason,
		get editor() {
			return session.editor;
		},
		get loaded() {
			return session.loaded;
		},
		get available() {
			return session.available;
		},
		get destroyed() {
			return session.destroyed;
		},
		get dirty() {
			return session.dirty;
		},
	});
	function selectedTaskTitle() {
		const editor = session.editor;
		if (!editor || blockSelection(editor)) return;
		const { from, to } = editor.state.selection;
		const item = unitAt(editor, from);
		if (
			item?.node.type.name !== "taskItem" ||
			unitAt(editor, to)?.pos !== item.pos
		)
			return;
		const line = item.node.firstChild;
		return line
			?.textBetween(0, line.content.size, " ", " ")
			.replace(/\s+/g, " ")
			.trim();
	}

	const { blockStyle, paintButton, showShortcuts } = mountDocToolbar({
		get editor() {
			return session.editor;
		},
		run,
		popovers,
		focusEditorOnClose,
		addList,
		toolbar,
		menu,
		colors,
		shortcuts,
		imageInput,
		editable,
		visitor,
		mac,
		controls,
		buttons,
		openLink,
		openTablePicker: (anchor) => openTablePicker(anchor),
		docExport,
		toggleHeadings,
		taskDraft: visitor
			? undefined
			: {
					canOpen: () => !!selectedTaskTitle(),
					open: () => {
						const title = selectedTaskTitle();
						if (!title) return;
						void bridge
							.call("doc.openTaskDraft", { title: title.slice(0, 500) })
							.catch((error) =>
								say(reason(error, "The task form could not be opened."), true),
							);
					},
				},
	});

	const { showAppearance } = mountDocAppearance({
		toolbar,
		page,
		appearanceMenu,
		popovers,
		editable,
		focusEditorOnClose,
		get draft() {
			return session.draft;
		},
		setDraft: session.setDraft,
		changed: session.changed,
	});

	menu.onclick = () => closePop(menu);
	menu.onkeydown = (event) => {
		const items = [
				...menu.querySelectorAll<HTMLButtonElement>("button:enabled"),
			],
			step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
		if (!step || items.length === 0) return;
		event.preventDefault();
		items[
			(items.indexOf(document.activeElement as HTMLButtonElement) +
				step +
				items.length) %
				items.length
		]!.focus();
	};

	linkForm.onsubmit = (event) => {
		event.preventDefault();
		const { editor } = session;
		if (!editor?.isEditable) return;
		let href = linkInput.value.trim();
		const chain = run().extendMarkRange("link");
		if (!href) chain.unsetLink().run();
		else {
			if (!/^(https?:|mailto:)/i.test(href))
				href = (/^[^/\s]+@[^/\s]+$/.test(href) ? "mailto:" : "https://") + href;
			if (editor.state.selection.empty && !editor.isActive("link"))
				chain.insertContent({
					type: "text",
					text: href,
					marks: [{ type: "link", attrs: { href } }],
				});
			else chain.setLink({ href });
			chain.run();
		}
		closePop(linkForm);
	};
	// Pressing Apply must not take focus from the field and close the card.
	get(".doc-link button").onmousedown = (event) => event.preventDefault();
	linkForm.addEventListener("focusout", (event) => {
		if (!linkForm.contains(event.relatedTarget as Node | null))
			closePop(linkForm);
	});
	imageInput.onchange = () => {
		const file = imageInput.files?.[0];
		imageInput.value = "";
		if (file) void addImage(file);
	};
	const dropped = (event: ClipboardEvent | DragEvent) => {
		const data =
			"clipboardData" in event ? event.clipboardData : event.dataTransfer;
		const file = [...(data?.files ?? [])].find((item) =>
			item.type.startsWith("image/"),
		);
		const { editor } = session;
		if (!file || !editor?.isEditable) return;
		event.preventDefault();
		event.stopPropagation();
		if ("clientX" in event) {
			const at = editor.view.posAtCoords({
				left: event.clientX,
				top: event.clientY,
			});
			if (at) editor.commands.setTextSelection(at.pos);
		}
		void addImage(file);
	};
	page.addEventListener("paste", dropped, true);
	page.addEventListener("drop", dropped, true);

	const { openTablePicker } = createDocTables({
		get editor() {
			return session.editor;
		},
		run,
		popovers,
		page,
		tablePicker,
		tableMenu,
		tablePills,
		isDragging: () => isDragging(),
	});
	const { isDragging } = mountDocBlockHandles({
		copyHeadingLink: context.documentUrl
			? async (unit) => {
					const { editor } = session;
					if (
						!editor?.isEditable ||
						editor.state.doc.nodeAt(unit.pos) !== unit.node
					)
						return say("The heading changed. Open its menu again.");
					const id = unit.node.attrs.headingId || crypto.randomUUID();
					if (!unit.node.attrs.headingId)
						editor.view.dispatch(
							editor.state.tr.setNodeAttribute(unit.pos, "headingId", id),
						);
					const url = new URL(context.documentUrl!);
					url.searchParams.set("heading", id);
					const savedLink = async () => {
						if (session.dirty) await save();
						if (
							!session.loaded?.revision.content.richText.content.some(
								(node) =>
									node.type === "heading" && node.attrs?.headingId === id,
							)
						)
							throw new Error("Save the heading before copying its link.");
						return url.href;
					};
					try {
						// Safari needs the clipboard request during the click, even when
						// its contents depend on a save that hasn't finished yet.
						if (
							typeof ClipboardItem !== "undefined" &&
							navigator.clipboard?.write
						)
							await navigator.clipboard.write([
								new ClipboardItem({
									"text/plain": savedLink().then(
										(text) => new Blob([text], { type: "text/plain" }),
									),
								}),
							]);
						else await navigator.clipboard.writeText(await savedLink());
						say("Heading link copied.", false, [], true);
					} catch (error) {
						say(reason(error, "Could not copy the heading link."), true);
					}
				}
			: undefined,
		get editor() {
			return session.editor;
		},
		popovers,
		addList,
		page,
		blockMenu,
		handle,
		addButton,
		gutter,
		ghost,
		drop,
		mac,
	});
	const keydown = (event: KeyboardEvent) => {
		const { editor } = session;
		const { openPop } = popovers;
		const key = event.key.toLowerCase(),
			mod = event.metaKey || event.ctrlKey;
		const target = event.target as Node;
		if (!root.contains(target) && !(key === "escape" && openPop)) return;
		// Whole blocks: Esc selects them, then arrows, Backspace, Cmd+D and Enter.
		if (
			editor?.isEditable &&
			!openPop &&
			editor.view.dom.contains(target) &&
			blockSelectionKey(editor, event)
		) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (
			openPop?.kind === "slash" &&
			/^(arrow(up|down)|enter|tab|escape)$/.test(key)
		) {
			if (!handleSlashKey(key)) return;
		} else if (mod && key === "z" && !event.shiftKey && session.offering) {
			// The agent's change is the newest one: undo takes that back first.
			undoLanded();
			event.stopPropagation();
		} else if (key === "escape") {
			if (!openPop) return;
			closePop(openPop.pop, true);
		} else if (mod && key === "s") void save();
		else if (mod && key === "/") {
			event.preventDefault();
			event.stopPropagation();
			if (isPopOpen(shortcuts)) closePop(shortcuts);
			else showShortcuts();
		} else if (mod && key === "k") openLink();
		else if (
			comments?.available &&
			mod &&
			event.altKey &&
			event.code === "KeyM"
		)
			comments.start();
		else if (editor?.isEditable && mod && event.shiftKey && key === "x")
			run().toggleStrike().run();
		else if (editor?.isEditable && mod && event.shiftKey && key === "h")
			editor.isActive("highlight")
				? run().unsetHighlight().run()
				: run().setHighlight({ color: DEFAULT_HIGHLIGHT }).run();
		else if (editor?.isEditable && mod && key === "\\")
			run().unsetAllMarks().run();
		else if (
			editor?.isEditable &&
			mod &&
			event.altKey &&
			/^Digit[0-3]$/.test(event.code)
		)
			applyDocumentStyle(
				editor,
				event.code === "Digit0"
					? "paragraph"
					: (event.code.slice(5) as "1" | "2" | "3"),
			);
		else if (
			editor?.isEditable &&
			mod &&
			key === "enter" &&
			editor.isActive("taskItem")
		)
			run()
				.updateAttributes("taskItem", {
					checked: !editor.getAttributes("taskItem").checked,
				})
				.run();
		else if (mod && key === "d" && editor?.isEditable && !event.shiftKey)
			duplicateDocumentBlock(editor, editor.state.selection.$from.index(0));
		else if (
			editor &&
			event.altKey &&
			event.shiftKey &&
			(key === "arrowup" || key === "arrowdown")
		)
			moveDocumentBlock(editor, key === "arrowup" ? -1 : 1);
		else return;
		event.preventDefault();
		// Handled here: the editor's own binding for the same keys must not run too.
		event.stopPropagation();
	};
	workspaceFiles.observe();
	const onScroll = () => {
		reportFileSlots();
		toolbar.parentElement!.toggleAttribute("data-scrolled", scrollY > 2);
		updateOutlineCurrent();
		session.followAgentCaret();
	};
	const onResize = () => {
		scheduleOutline();
		reportFileSlots();
	};
	window.addEventListener("message", onMessage);
	window.addEventListener("online", onOnline);
	window.addEventListener("offline", mark);
	window.addEventListener("beforeunload", beforeUnload);
	window.addEventListener("pagehide", flush);
	window.addEventListener("scroll", onScroll, { passive: true });
	window.addEventListener("resize", onResize, { passive: true });
	document.addEventListener("visibilitychange", flush);
	document.addEventListener("pointerdown", pointerdown, true);
	document.addEventListener("keydown", keydown, true);
	paint();
	await session.start();
	let written = false;
	const places = mountPeoplePlaces({
		bridge,
		slot,
		root: page,
		place: () => {
			const { editor } = session;
			// Only opening the file puts nobody at its first word.
			written ||= !!editor?.isFocused;
			if (!editor || !written) return null;
			const { anchor, head } = editor.state.selection;
			return { target: "text", anchor, head };
		},
		locate: ({ head }) => {
			const { editor } = session;
			if (!editor || editor.isDestroyed) return null;
			const at = editor.view.coordsAtPos(
				Math.min(head, editor.state.doc.content.size),
			);
			const { bottom } = toolbar.getBoundingClientRect();
			return {
				box: {
					left: at.left,
					top: at.top,
					width: 0,
					height: at.bottom - at.top,
				},
				within: {
					left: 0,
					top: bottom,
					width: innerWidth,
					height: innerHeight - bottom,
				},
			};
		},
	});
	session.editor?.on("transaction", ({ transaction }) => {
		// Others send their place again once they have this person's words.
		if (transaction.docChanged && !isReceived(transaction))
			places.shift((position) => transaction.mapping.map(position));
	});
	style.append(
		".tiptap [data-output-search-match]{outline:2px solid var(--pri);border-radius:4px}",
	);
	await bridge.onNavigate?.((anchor) => {
		const passage = parseOutputPassage(anchor);
		const { loaded, editor, dirty, destroyed } = session;
		if (
			destroyed ||
			!editor ||
			!loaded ||
			passage?.outputId !== loaded.output.id
		)
			return;
		editor.view.dom
			.querySelector("[data-output-search-match]")
			?.removeAttribute("data-output-search-match");
		if (dirty || passage.revision !== loaded.revision.revision) {
			say(
				"Search again to find this passage in the current saved version.",
				false,
				[],
				true,
			);
			return;
		}
		editor.state.doc.forEach((_node, position, index) => {
			if (index !== passage.index) return;
			const block = editor.view.nodeDOM(position);
			if (!(block instanceof HTMLElement)) return;
			block.setAttribute("data-output-search-match", "");
			block.scrollIntoView({ block: "center" });
		});
	});
	return {
		get editor() {
			return session.editor;
		},
		get dirty() {
			return session.dirty;
		},
		save,
		destroy() {
			session.stop();
			places.stop();
			comments?.stop();
			const { openPop } = popovers;
			stopOutline();
			cancelAnimationFrame(frame);
			workspaceFiles.stop();
			session.editor?.destroy();
			style.remove();
			window.removeEventListener("message", onMessage);
			window.removeEventListener("online", onOnline);
			window.removeEventListener("offline", mark);
			window.removeEventListener("beforeunload", beforeUnload);
			window.removeEventListener("pagehide", flush);
			window.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", onResize);
			document.removeEventListener("visibilitychange", flush);
			document.removeEventListener("pointerdown", pointerdown, true);
			document.removeEventListener("keydown", keydown, true);
		},
	};
}
