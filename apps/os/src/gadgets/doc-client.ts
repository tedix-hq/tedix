import {
	DOC_SOURCE_TASKS_METHOD,
	DOC_TASK_DRAFT_MAX,
	type DocSourceTask,
	type DocTaskDraft,
} from "../lib/doc-task-draft";
import { showTaskProgress } from "./doc-task-progress";
import { APP_RUNTIME_FIGURE_SOURCE_CHANGED_METHOD } from "../lib/app-runtime-protocol";
import { checklistTaskTitle, selectedTaskRows } from "./doc-task-rows";
import { documentColorCss } from "@tedix/api-contract/utils/os-document-colors";
import { duplicateDocumentBlock } from "@tedix/document-model/formatting";
import { fileToStoredImage } from "../lib/image-downscale";
import { isConnectionError } from "../lib/orpc-error";
import { parseOutputPassage } from "../lib/output-passage";
import { withoutSuggestions } from "@tedix/document-model/suggestion-marks";
import { isReceived } from "@tedix/document-model/steps";
import { mountDocAppearance } from "./doc-appearance";
import { mountDocBlockHandles } from "./doc-block-handles";
import { blockSelection, blockSelectionKey, unitAt } from "./doc-blocks";
import type { DocClientBridge } from "./doc-client-types";
import {
	applyDocumentStyle,
	currentDocumentStyle,
	type Editor,
} from "./doc-engine";
import { mountDocComments } from "./doc-comments";
import { createDocExport } from "./doc-export";
import { mountDocFind } from "./doc-find";
import {
	indentBlocks,
	insertPageBreak,
	tableFromTypedLine,
} from "./doc-insert";
import { DEFAULT_HIGHLIGHT, mountDocLayout } from "./doc-layout";
import { mountDocLook } from "./doc-look";
import { createDocOutline } from "./doc-outline";
import { pastedPictures } from "./doc-paste";
import { chosenPicture } from "./doc-pictures";
import { createDocPopovers } from "./doc-popovers";
import { mountDocReportFigures } from "./doc-report-figures";
import { pastedSheetChart, storeChartSnapshot } from "./doc-sheet-chart";
import { createDocSession } from "./doc-session";
import { createDocSlashMenu } from "./doc-slash-menu";
import { mountDocSuggestions } from "./doc-suggest";
import { createDocTables } from "./doc-tables";
import { clearFormatting, stepTextSize } from "./doc-text-style";
import { mountDocToolbar } from "./doc-toolbar";
import { mountDocTranslation } from "./doc-translation";
import { mountDocWorkspaceFiles } from "./doc-workspace-files";
import { mountPeoplePlaces } from "./people-places";

type Context = {
	documentUrl?: string;
	canReadSourceTasks?: boolean;
	canCompareFigures?: boolean;
	canTranslateCopy?: boolean;
	workspaceId: string;
	role: string;
	capabilities?: string[];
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
		linkActions,
		findBar,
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
	// Someone who may only comment can suggest changes. Whether they may is known
	// once Tedix says who they are on a suggestion.
	const suggestOnly =
		context.role === "use" &&
		!!context.grants?.some(
			(grant) =>
				grant.slot === slot && grant.operations.includes("outputs.patch"),
		);

	let frame = 0;
	const buttons: {
		node: HTMLButtonElement;
		active?: () => boolean;
		can?: () => boolean;
	}[] = [];

	const reason = (error: unknown, fallback: string) =>
		isConnectionError(error)
			? "No connection"
			: error instanceof Error && error.message
				? error.message
				: fallback;

	const session = createDocSession({
		bridge,
		slot,
		workspaceId: context.workspaceId,
		editable,
		suggestOnly,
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
		onMessage: onSessionMessage,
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
	let suggestions: ReturnType<typeof mountDocSuggestions> | undefined;
	let suggestedEditor: Editor | undefined;
	let watchedTasks = false;
	let sourceTasks: readonly DocSourceTask[] | undefined;
	let appliedTasks: typeof sourceTasks;
	let taskProgressEditor: Editor | undefined;
	const openTask = (taskId: string) => {
		void bridge
			.call("doc.openRowTask", taskId)
			.catch((error) =>
				say(reason(error, "The task could not be opened."), true),
			);
	};
	function onMessage(event: MessageEvent) {
		if (
			context.canReadSourceTasks &&
			event.source === window.parent &&
			event.data?.jsonrpc === "2.0" &&
			event.data.method === DOC_SOURCE_TASKS_METHOD &&
			Array.isArray(event.data.params)
		) {
			sourceTasks = event.data.params;
			controls();
			return;
		}
		if (
			event.source === window.parent &&
			event.data?.jsonrpc === "2.0" &&
			event.data.method === APP_RUNTIME_FIGURE_SOURCE_CHANGED_METHOD
		) {
			void reportFigures.refreshNotice(true);
			return;
		}
		onSessionMessage(event);
	}
	let printedDoc: Editor["state"]["doc"] | undefined;
	let printedAppearance: string | undefined;
	// Coalesce document and toolbar updates to once per frame.
	function paint() {
		frame = 0;
		const { editor, available, destroyed } = session;
		if (destroyed) return;
		void reportFigures.refreshNotice();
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
		if (editor && available && (editable || suggestOnly) && !visitor) {
			if (suggestedEditor !== editor) {
				suggestions?.stop();
				suggestedEditor = editor;
				suggestions = mountDocSuggestions({
					editor,
					toolbar,
					page,
					only: suggestOnly,
					say,
					turned() {
						mark();
						controls();
					},
				});
			}
			suggestions!.draw();
		}
		// Native browser print cannot paginate the sandboxed editor iframe.
		// Keep the host ready to print, including changes still awaiting a save.
		const doc = available ? editor?.state.doc : undefined;
		if (context.canReadSourceTasks && doc && editor) {
			if (!watchedTasks && doc !== printedDoc) {
				doc.descendants((node) => {
					if (node.type.name === "taskList") watchedTasks = true;
					return !watchedTasks;
				});
				if (watchedTasks)
					void bridge.call("doc.watchSourceTasks").catch(() => undefined);
			}
			if (
				sourceTasks &&
				(appliedTasks !== sourceTasks || taskProgressEditor !== editor)
			) {
				appliedTasks = sourceTasks;
				taskProgressEditor = editor;
				showTaskProgress(editor, { tasks: sourceTasks, openTask });
			}
		}
		const appearance = doc ? session.draft?.appearance : undefined;
		const printed = JSON.stringify(appearance);
		if (doc !== printedDoc || printed !== printedAppearance) {
			printedDoc = doc;
			printedAppearance = printed;
			void bridge
				.call(
					"doc.printContent",
					doc
						? { richText: withoutSuggestions(doc).toJSON(), appearance }
						: null,
				)
				.catch(() => undefined);
		}
		if (find.open) find.refresh();
		const on =
			!!editor &&
			available &&
			(editable || (suggestOnly && editor.storage.suggesting.on));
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
		if (editor) sizeField?.show(editor, on);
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
	const find = mountDocFind({
		bar: findBar,
		get editor() {
			return session.editor;
		},
	});
	const reportFigures = mountDocReportFigures(root, bridge, {
		getEditor: () => (session.available ? session.editor : undefined),
		source: () => session.draft?.figureSource,
		canCompare: !!context.canCompareFigures,
		remember(source) {
			if (!editable || !session.draft || !session.available) return;
			session.setDraft({ ...session.draft, figureSource: source });
			session.changed();
		},
	});
	/** The link's card: its address, and what can be done with it. */
	function openLink(owner?: HTMLElement, clicked?: string) {
		const { editor } = session;
		if (!editor?.isEditable) return;
		linkInput.value =
			clicked ?? String(editor.getAttributes("link").href ?? "");
		linkActions.hidden = !linkInput.value;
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
		// After a click on the link the caret stays in the text.
		if (!clicked) linkInput.select();
	}
	function followLink(url: string) {
		// The editor runs apart from the page and cannot start a mail app.
		if (/^mailto:/i.test(url)) {
			const address = url.slice(7).split("?")[0]!;
			void navigator.clipboard.writeText(address).then(
				() => say(`${address} copied.`, false, [], true),
				() => say(`Write to ${address}`),
			);
			return;
		}
		void bridge
			.call("app.openLink", { url })
			.catch(() =>
				say("This link can't be opened here. Copy it instead.", true),
			);
	}
	// The picture is stored with the file; the document names it.
	const storeImage = async (dataUrl: string) =>
		(
			await bridge.call<{ reference: string }>("outputs.uploadImage", {
				slot,
				dataUrl,
			})
		).reference;
	async function addImage(file: File) {
		if (!session.editor?.isEditable) return;
		try {
			if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw 0;
			// Large pictures are scaled down so they stay quick to load.
			const src = await storeImage(await fileToStoredImage(file));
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
	const canPasteChart = () =>
		editable && !visitor && !session.editor?.storage.suggesting.on;
	const { slashSync, handleSlashKey, openInsert } = createDocSlashMenu({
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
		canPasteChart,
		showChartHelp: say,
	});
	const docExport = createDocExport({
		root,
		beforePdf: reportFigures.beforePdf,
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
	const translation = context.canTranslateCopy
		? mountDocTranslation({
				root,
				bridge,
				slot,
				workspaceId: context.workspaceId,
			})
		: undefined;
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
		return checklistTaskTitle(item.node);
	}

	function taskRows() {
		const editor = session.editor;
		return editor && !blockSelection(editor)
			? selectedTaskRows(editor)
			: undefined;
	}

	function openTaskDraft(draft: DocTaskDraft) {
		closePop(menu, false);
		void bridge
			.call("doc.openTaskDraft", draft)
			.catch((error) =>
				say(reason(error, "The task form could not be opened."), true),
			);
	}

	const { blockStyle, paintButton, sizeField, showShortcuts } = mountDocToolbar(
		{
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
			openInsert,
			openTablePicker: (anchor) => openTablePicker(anchor),
			openFind: find.show,
			openReportFigures: context.canCompareFigures
				? () => {
						closePop(menu, true);
						void reportFigures.show();
					}
				: undefined,
			docExport,
			openTranslation: translation
				? () => {
						closePop(menu, true);
						translation.show();
					}
				: undefined,
			toggleHeadings,
			openSourceTasks: context.canReadSourceTasks
				? () => {
						closePop(menu, true);
						void bridge
							.call("doc.openSourceTasks")
							.catch((error) =>
								say(reason(error, "The task list could not be opened."), true),
							);
					}
				: undefined,
			taskDraft: visitor
				? undefined
				: {
						canOpen: () => !!selectedTaskTitle(),
						open: () => {
							const title = selectedTaskTitle();
							if (!title) return;
							openTaskDraft({ title: title.slice(0, 500) });
						},
					},
			taskBatch: visitor
				? undefined
				: {
						canOpen: () => !!taskRows()?.length,
						open: () => {
							const rows = taskRows();
							if (!rows?.length) return;
							if (rows.length > DOC_TASK_DRAFT_MAX) {
								closePop(menu, false);
								say(
									`Choose a table or list with up to ${DOC_TASK_DRAFT_MAX} tasks.`,
									true,
								);
								return;
							}
							openTaskDraft({ rows });
						},
					},
		},
	);

	const look = mountDocLook({
		bridge,
		slot,
		page,
		main: root.querySelector("main")!,
		editable,
		workspace:
			!visitor && context.capabilities?.includes("docs.workspaceLook") === true,
		get draft() {
			return session.draft;
		},
		get editor() {
			return session.editor;
		},
		setDraft: session.setDraft,
		changed: session.changed,
		save,
		say: (text, bad) => say(text, bad, [], !bad),
		reason,
	});
	const { showAppearance } = mountDocAppearance({
		look,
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

	menu.onclick = (event) => {
		if ((event.target as Element).closest("button")) closePop(menu);
	};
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
	for (const node of linkForm.querySelectorAll("button"))
		node.onmousedown = (event) => event.preventDefault();
	linkActions.onclick = (event) => {
		const action = (event.target as HTMLElement).closest("button")?.name;
		const href = linkInput.value.trim();
		if (action === "open") followLink(href);
		else if (action === "copy")
			void navigator.clipboard.writeText(href).then(
				() => say("Link copied.", false, [], true),
				() => say("Could not copy the link.", true),
			);
		else if (action === "remove")
			run().extendMarkRange("link").unsetLink().run();
		else return;
		closePop(linkForm);
	};
	page.addEventListener("click", (event) => {
		const { editor: current } = session;
		if (event.target === page && current?.isEditable) {
			// The empty page below the text belongs to the text.
			const text = current.view.dom.getBoundingClientRect();
			if (event.clientX >= text.left && event.clientY >= text.bottom)
				current.commands.focus("end");
			return;
		}
		const link = (event.target as HTMLElement).closest<HTMLAnchorElement>(
			".tiptap a[href]",
		);
		if (!link) return;
		event.preventDefault();
		const { editor } = session;
		const href = link.getAttribute("href")!;
		if (event.metaKey || event.ctrlKey || !editor?.isEditable)
			return followLink(href);
		if (getSelection()?.isCollapsed === false) return;
		// The editor reads the new caret after the click; the card needs it now.
		const at = editor.view.posAtCoords({
			left: event.clientX,
			top: event.clientY,
		});
		if (at) editor.commands.setTextSelection(at.pos);
		openLink(undefined, href);
	});
	linkForm.addEventListener("focusout", (event) => {
		if (!linkForm.contains(event.relatedTarget as Node | null))
			closePop(linkForm);
	});
	async function pasteChart(
		editor: Editor,
		chart: NonNullable<ReturnType<typeof pastedSheetChart>>,
	) {
		const { doc, selection } = editor.state;
		try {
			const src = await storeChartSnapshot(chart, storeImage);
			if (session.destroyed || session.editor !== editor || !editor.isEditable)
				return;
			if (editor.state.doc !== doc || !editor.state.selection.eq(selection)) {
				say("The document or selection changed. Paste the chart again.", true);
				return;
			}
			const title = chart.title || "Sheet chart";
			const alt = `${title} (Sheet snapshot)`;
			const picture = chosenPicture(editor);
			if (picture) {
				editor.view.dispatch(
					editor.state.tr
						.setNodeAttribute(picture.from, "src", src)
						.setNodeAttribute(picture.from, "alt", alt),
				);
			} else if (
				!editor.commands.insertContent([
					{ type: "image", attrs: { src, alt } },
					{
						type: "paragraph",
						attrs: { caption: true },
						content: [{ type: "text", text: `${title} · Sheet snapshot` }],
					},
				])
			) {
				say("Place the cursor in the report and paste the chart again.", true);
				return;
			}
			say(
				"Sheet snapshot added. To refresh it, copy the chart again in Sheets, select the picture here, and paste.",
			);
		} catch (error) {
			if (!session.destroyed)
				say(reason(error, "The chart snapshot could not be inserted."), true);
		}
	}
	imageInput.onchange = () => {
		const pictures = [...(imageInput.files ?? [])];
		imageInput.value = "";
		void (async () => {
			for (const picture of pictures) await addImage(picture);
		})();
	};
	const dropped = (event: ClipboardEvent | DragEvent) => {
		const data =
			"clipboardData" in event ? event.clipboardData : event.dataTransfer;
		const { editor } = session;
		if (!editor?.isEditable) return;
		const chart = "clipboardData" in event && data && pastedSheetChart(data);
		if (chart && editor.view.dom.contains(event.target as Node)) {
			event.preventDefault();
			event.stopPropagation();
			if (!canPasteChart()) {
				say("You need workspace edit access to add a chart snapshot.", true);
				return;
			}
			void pasteChart(editor, chart);
			return;
		}
		const pictures = pastedPictures(data);
		if (!pictures.length) return;
		event.preventDefault();
		event.stopPropagation();
		if ("clientX" in event) {
			const at = editor.view.posAtCoords({
				left: event.clientX,
				top: event.clientY,
			});
			if (at) editor.commands.setTextSelection(at.pos);
		}
		void (async () => {
			for (const picture of pictures) await addImage(picture);
		})();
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
		const writing = !!editor?.isEditable && editor.view.dom.contains(target);
		// Typing on after a click on a link puts its card away.
		if (writing && isPopOpen(linkForm) && !mod && key !== "escape")
			closePop(linkForm);
		// Whole blocks: Esc selects them, then arrows, Backspace, Cmd+D and Enter.
		if (writing && !openPop && blockSelectionKey(editor!, event)) {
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
		else if (
			!visitor &&
			session.loaded &&
			mod &&
			key === "p" &&
			!event.shiftKey &&
			!event.altKey
		)
			void docExport.exportAs("pdf", "PDF");
		else if (mod && key === "f" && !event.shiftKey && !event.altKey)
			find.show(false);
		else if (mod && event.shiftKey && key === "h") find.show(true);
		else if (mod && key === "g" && find.open)
			find.step(event.shiftKey ? -1 : 1);
		else if (
			writing &&
			key === "enter" &&
			!mod &&
			!event.shiftKey &&
			!event.isComposing &&
			tableFromTypedLine(editor!)
		) {
			// The typed line is a table now; Enter has done its work.
		} else if (mod && key === "/") {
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
		else if (editor?.isEditable && mod && event.shiftKey && key === "u")
			editor.isActive("highlight")
				? run().unsetHighlight().run()
				: run().setHighlight({ color: DEFAULT_HIGHLIGHT }).run();
		else if (editor?.isEditable && mod && key === "\\") clearFormatting(editor);
		else if (
			editor?.isEditable &&
			mod &&
			!event.altKey &&
			(event.code === "Period" || event.code === "Comma")
		) {
			const up = event.code === "Period";
			if (event.shiftKey) stepTextSize(editor, up ? 1 : -1);
			else
				run()
					.toggleMark(up ? "superscript" : "subscript")
					.run();
		} else if (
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
		else if (writing && mod && key === "enter" && editor!.isActive("taskItem"))
			run()
				.updateAttributes("taskItem", {
					checked: !editor!.getAttributes("taskItem").checked,
				})
				.run();
		else if (writing && mod && key === "enter") insertPageBreak(editor!);
		else if (writing && mod && !event.altKey && (key === "]" || key === "["))
			indentBlocks(editor!, key === "]" ? 1 : -1);
		else if (mod && key === "d" && editor?.isEditable && !event.shiftKey)
			duplicateDocumentBlock(editor, editor.state.selection.$from.index(0));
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
	let previousHeight = window.innerHeight;
	let caretFrame = 0;
	const onResize = () => {
		scheduleOutline();
		reportFileSlots();
		popovers.openPop?.reposition?.();
		const height = window.innerHeight;
		const shrinking = height < previousHeight;
		previousHeight = height;
		if (!shrinking || caretFrame) return;
		// The parent sizes the sandbox to the visible viewport. Reveal the
		// actual selection head in this frame, below its sticky toolbar.
		caretFrame = requestAnimationFrame(() => {
			caretFrame = 0;
			const { editor } = session;
			if (!editor?.isFocused) return;
			const caret = editor.view.coordsAtPos(editor.state.selection.head);
			const top = toolbar.getBoundingClientRect().bottom + 8;
			const bottom = window.innerHeight - 8;
			if (bottom <= top) return;
			const delta =
				caret.bottom > bottom
					? caret.bottom - bottom
					: Math.min(0, caret.top - top);
			if (delta) window.scrollBy({ top: delta, behavior: "instant" });
		});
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
			suggestions?.stop();
			const { openPop } = popovers;
			stopOutline();
			reportFigures.stop();
			docExport.stop();
			translation?.stop();
			cancelAnimationFrame(frame);
			cancelAnimationFrame(caretFrame);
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
