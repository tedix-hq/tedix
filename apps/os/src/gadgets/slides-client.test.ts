import { createNumberFormatters } from "@/lib/format";
import { editableCopyContent } from "@tedix/document-model/office-file-copy";
import * as slideImageUpload from "@/lib/slide-image-upload";
import { createDateFormatter } from "@/lib/time";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { mountSlidesClient } from "./slides-client";
import { slideFromLayout, updateSlideBrand } from "./slides-brand";
import type { SlidesClientBridge } from "./slides-context";
import { projectDeck } from "@tedix/api-contract/utils/os-output-content";
import {
	OsOutputContentSchema,
	type PresentationContent,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { projectPresentationDeck } from "@tedix/api-contract/utils/presentation-patch";
import {
	slideArrowEndpoints,
	slideConnectorElements,
} from "@tedix/api-contract/utils/presentation-style";

const projections = { presentationSlides: projectPresentationDeck };

const output = {
	id: "22222222-2222-4222-8222-222222222222",
	workspaceId: "11111111-1111-4111-8111-111111111111",
	title: "Launch canvas",
};
const cleanup = new Set<() => void>();
afterEach(() => {
	vi.useRealTimers();
	cleanup.forEach((close) => close());
	vi.restoreAllMocks();
});
const button = (id: string) =>
	document.querySelector<HTMLButtonElement>(`#${id}`)!;
const field = (label: string) =>
	document.querySelector<HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
const status = () => document.querySelector(".slides-status")?.textContent;
const stageElement = () =>
	document.querySelector<HTMLElement>(
		'.slides-stage [data-element-id="title-1"]',
	)!;

function openTitleInspector() {
	stageElement().dispatchEvent(
		new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }),
	);
	document
		.querySelector(".slides-stage")!
		.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
	button("format").click();
	return field("Text");
}

function editInspectorText(text: string) {
	const input = openTitleInspector();
	input.value = text;
	input.dispatchEvent(new Event("change"));
}

function fixture(
	withLateSlide = false,
	slideName = "One",
	file = output,
	{ firstRevision = false, role = "owner" } = {},
) {
	let denied = false;
	let draftGate: Promise<void> | undefined;
	let revision = firstRevision ? 1 : 3;
	let draft: { revision: number; content: PresentationContent } | null = null;
	let content = projectDeck({
		width: 1200,
		height: 675,
		activeSlideId: "slide-1",
		slides: [
			{
				id: "slide-1",
				name: slideName,
				layout: "title-content",
				background: "#ffffff",
				notes: "Preserved notes",
				elements: [
					{
						id: "title-1",
						type: "title",
						x: 72,
						y: 60,
						width: 800,
						height: 100,
						text: "Original title",
						style: {},
					},
				],
			},
		],
	});
	if (withLateSlide) {
		const first = content.deck.slides[0]!;
		content = projectDeck({
			...content.deck,
			slides: [
				first,
				...Array.from({ length: 30 }, (_, index) => ({
					...first,
					id: `later-${index}`,
					elements: [
						{
							...first.elements[0]!,
							id: `title-${index}`,
							text: `Later slide ${index}`,
						},
					],
				})),
			],
		});
	}
	let navigate: ((anchor: string) => void) | undefined;
	const stored = new Map([[revision, content]]);
	const save = (next: PresentationContent) => {
		content = next;
		stored.set(++revision, next);
	};
	const call = vi.fn(
		async (method: string, args?: unknown): Promise<unknown> => {
			const input = args as {
				slot: string;
				content: PresentationContent;
				revision?: number;
				baseRevision: number;
				sinceRevision: number;
				patch: OutputPatch;
			};
			if (method === "context")
				return {
					workspaceId: file.workspaceId,
					role,
					settings: { slot: "slides" },
					grants: [
						{
							slot: "slides",
							operations:
								role === "view"
									? ["outputs.read"]
									: ["outputs.read", "outputs.write"],
						},
					],
				};
			if (denied && method !== "app.draft.clear")
				throw new Error("Source access denied");
			if (method === "app.draft.read") return structuredClone(draft);
			if (method === "app.draft.write") {
				await draftGate;
				draft = structuredClone({
					revision: input.revision!,
					content: input.content,
				});
				return null;
			}
			if (method === "app.draft.clear") {
				draft = null;
				return null;
			}
			if (method === "outputs.readRevision") {
				const requested = input.revision ?? revision;
				return {
					output: file,
					revision: {
						revision: requested,
						content: structuredClone(stored.get(requested)),
					},
				};
			}
			if (method === "outputs.patch") {
				if (input.slot !== "slides" || input.baseRevision !== revision)
					throw Object.assign(new Error("Revision conflict"), {
						code: "revision_conflict",
					});
				const next = OsOutputContentSchema.parse(
					applyOutputPatch(content, input.patch, projections),
				);
				if (next.kind !== "presentation") throw new Error("Wrong content kind");
				save(next);
				return { output: file, revision: { revision }, catchUp: null };
			}
			if (method === "outputs.changes") {
				const since = stored.get(input.sinceRevision);
				if (!since) throw new Error("Output revision not found");
				return {
					output: file,
					revision: { revision, createdByKind: "user" },
					patch: diffOutputContent(since, content),
				};
			}
			throw new Error(`Unexpected method: ${method}`);
		},
	);
	return {
		bridge: {
			call,
			onNavigate: async (handler: (anchor: string) => void) => {
				navigate = handler;
			},
			format: {
				...createNumberFormatters(() => "en-US"),
				date: createDateFormatter(
					() => "en-US",
					() => "UTC",
				).format,
			},
		} as SlidesClientBridge,
		call,
		navigate: (anchor: string) => navigate?.(anchor),
		content: () => content,
		seed(deck: NonNullable<PresentationContent["deck"]>) {
			save(
				OsOutputContentSchema.parse(projectDeck(deck)) as PresentationContent,
			);
		},
		draft: () => draft,
		holdDraftWrites() {
			const gate = Promise.withResolvers<void>();
			draftGate = gate.promise;
			return gate.resolve;
		},
		deny() {
			denied = true;
		},
		external() {
			const deck = structuredClone(content.deck!);
			deck.slides[0]!.elements[0]!.text = "External title";
			save(projectDeck(deck));
		},
		notify(
			source: MessageEventSource | null = window.parent,
			slot = "slides",
			id = output.id,
		) {
			window.dispatchEvent(
				new MessageEvent("message", {
					source,
					data: {
						jsonrpc: "2.0",
						method: "tedix/outputs-changed",
						params: { outputs: [{ slot, outputId: id, revision }] },
					},
				}),
			);
		},
	};
}
async function mount(api = fixture()) {
	const root = document.createElement("div");
	document.body.replaceChildren(root);
	const app = await mountSlidesClient(root, api.bridge);
	const close = () => {
		app.destroy();
		root.remove();
		cleanup.delete(close);
	};
	cleanup.add(close);
	return { ...api, app, close };
}

async function edit() {
	const api = await mount();
	button("mode").click();
	return api;
}

describe("portable Slides canvas", () => {
	it("lets a member type on the first revision and shows the saved text when reopened in View", async () => {
		const api = await mount(
			fixture(false, "One", output, { firstRevision: true, role: "build" }),
		);
		const help = () => document.querySelector("#slides-help")?.textContent;
		expect(button("mode").textContent).toBe("Done");
		expect(help()).toContain("Double-click text to write");

		stageElement().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		const input = field("Edit canvas text");
		expect(document.activeElement).toBe(input);
		input.value = "First draft";
		input.dispatchEvent(new Event("input"));
		await api.app.save();
		api.close();

		await mount(api);
		expect(stageElement().textContent).toContain("First draft");
		expect(button("mode").textContent).toBe("Edit");
		expect(help()).not.toContain("Double-click");
		stageElement().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		expect(field("Edit canvas text")).toBeNull();
	});

	it("keeps a view-only visitor from writing on the first revision", async () => {
		const api = await mount(
			fixture(false, "One", output, { firstRevision: true, role: "view" }),
		);
		expect(button("mode").hidden).toBe(true);
		expect(document.querySelector("#slides-help")?.textContent).not.toContain(
			"Double-click",
		);
		expect(
			document.querySelector<HTMLElement>("#slides-editing-shortcuts")?.hidden,
		).toBe(true);
		stageElement().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		expect(field("Edit canvas text")).toBeNull();
		await api.app.save();
		expect(
			api.call.mock.calls.some(([method]) => method === "outputs.patch"),
		).toBe(false);
	});

	it("updates the read-only status when the host reports comment access", async () => {
		await mount(fixture(false, "One", output, { role: "view" }));
		const status = document.querySelector(".slides-status")!;
		expect(status.textContent).toBe("View only");
		for (const canComment of [true, false]) {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: {
						jsonrpc: "2.0",
						method: "tedix/comments",
						params: { canComment, threads: [], reveal: 0, start: 0 },
					},
				}),
			);
			expect(status.textContent).toBe(canComment ? "Can comment" : "View only");
			expect(button("mode").hidden).toBe(true);
		}
	});

	it("saves and clears a link from Format and opens it through the presenter", async () => {
		const api = await edit();
		openTitleInspector();
		const input = field("Link address");
		const url = "https://example.test/outline";
		input.value = url;
		input.dispatchEvent(new Event("change"));
		await api.app.save();
		expect(api.content().deck.slides[0]?.elements[0]?.link).toBe(url);
		expect(stageElement().querySelector("a")).toBeNull();
		button("present").click();
		const anchor = document.querySelector<HTMLAnchorElement>(
			".slides-present-stage a",
		)!;
		expect(anchor.href).toBe(url);
		anchor.click();
		expect(api.call).toHaveBeenCalledWith("app.openLink", {
			url,
			newTab: true,
		});
		button("exit").click();
		openTitleInspector();
		const link = field("Link address");
		link.value = "";
		link.dispatchEvent(new Event("change"));
		await api.app.save();
		expect(api.content().deck.slides[0]?.elements[0]?.link).toBeUndefined();
	});

	it("opens each inline link in the presenter and only searches its label", async () => {
		const api = fixture();
		const deck = api.content().deck!;
		const slide = deck.slides[0]!;
		const web = "http://example.test/hidden-destination";
		const mail = "mailto:crew@example.test";
		api.seed({
			...deck,
			slides: [
				{
					...slide,
					elements: [
						{
							...slide.elements[0]!,
							text: `See [Route](${web}) and [Contact](${mail}).`,
						},
					],
				},
			],
		});
		await mount(api);
		button("show-find").click();
		const search = field("Find in presentation");
		search.value = "hidden-destination";
		search.dispatchEvent(new Event("input"));
		expect(document.querySelector("#find-count")?.textContent).toBe(
			"No results",
		);
		search.value = "Contact";
		search.dispatchEvent(new Event("input"));
		expect(document.querySelector("#find-count")?.textContent).toBe("1 of 1");

		button("present").click();
		const links = [
			...document.querySelectorAll<HTMLAnchorElement>(
				".slides-present-stage a",
			),
		];
		expect(
			links.map((link) => [link.textContent, link.getAttribute("href")]),
		).toEqual([
			["Route", web],
			["Contact", mail],
		]);
		for (const link of links) link.click();
		expect(api.call).toHaveBeenCalledWith("app.openLink", {
			url: web,
			newTab: true,
		});
		expect(api.call).toHaveBeenCalledWith("app.openLink", {
			url: mail,
			newTab: true,
		});
	});

	it("rebinds an authored slide when the person loads another saved look", () => {
		const slot = {
			id: "headline",
			type: "title" as const,
			x: 60,
			y: 70,
			width: 800,
			height: 80,
			style: { fontSize: 36 },
		};
		const deck = projectDeck({
			width: 1200,
			height: 675,
			activeSlideId: "slide-1",
			theme: { background: "#edf4fa" },
			layouts: [{ id: "first-cover", name: "Cover", placeholders: [slot] }],
			slides: [
				{
					id: "slide-1",
					name: "Launch is ready",
					layout: "blank",
					layoutId: "first-cover",
					background: "#edf4fa",
					notes: "Thank the team.",
					elements: [
						{
							...slot,
							id: "title-1",
							placeholderId: slot.id,
							text: "Launch is ready",
							y: 100,
							layoutOverrides: ["y"],
						},
					],
				},
			],
		}).deck!;
		const switched = updateSlideBrand(
			deck,
			{
				theme: { background: "#fff5e8" },
				layouts: [
					{
						id: "second-cover",
						name: "Cover",
						placeholders: [
							{
								...slot,
								id: "hero",
								x: 140,
								width: 720,
								style: { fontSize: 48 },
							},
						],
					},
				],
			},
			true,
		);
		expect(switched.slides[0]).toMatchObject({
			layoutId: "second-cover",
			background: "#fff5e8",
			notes: "Thank the team.",
			elements: [
				{
					id: "title-1",
					placeholderId: "hero",
					x: 140,
					y: 100,
					width: 720,
					text: "Launch is ready",
					style: { fontSize: 48 },
				},
			],
		});
	});

	it("adds readable text boxes and grows their editor without a scrollbar", async () => {
		const api = await edit();
		button("insert").click();
		document.querySelector<HTMLButtonElement>('[data-insert="text"]')!.click();
		await api.app.save();
		const added = api.content().deck!.slides[0]!.elements.at(-1)!;
		expect(added).toMatchObject({
			type: "text",
			width: 850,
			height: 120,
			props: { autoHeight: true },
			style: { fontSize: 28 },
		});
		const box = document.querySelector<HTMLElement>(
			`.slides-stage [data-element-id="${added.id}"]`,
		)!;
		box.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		const input = field("Edit canvas text");
		input.value =
			"A readable sentence fits in a wide text box and grows as it wraps.";
		input.dispatchEvent(new Event("input"));
		expect(input.style.overflowY).toBe("hidden");
	});

	it("matches new slide text sizes to the first slide and uses short placeholders", () => {
		const deck = fixture().content().deck!;
		const first = deck.slides[0]!;
		deck.slides = [
			{
				...first,
				elements: [
					{ ...first.elements[0]!, style: { fontSize: 46 } },
					{
						...first.elements[0]!,
						id: "body-1",
						type: "text",
						text: "Text",
						style: { fontSize: 22 },
					},
				],
			},
		];
		const added = slideFromLayout(deck);
		expect(
			added.elements.map(({ type, text, style }) => ({
				type,
				text,
				fontSize: style.fontSize,
			})),
		).toEqual([
			{ type: "title", text: "Headline", fontSize: 46 },
			{ type: "text", text: "Text", fontSize: 22 },
		]);
	});

	it("looks through slides without saving, and reopens on the first", async () => {
		const api = await edit();
		button("add-slide").click();
		await api.app.save();
		const saves = () =>
			api.call.mock.calls.filter(([method]) => /patch|write/.test(method))
				.length;
		const before = saves();
		button("slide-previous").click();
		button("slide-next").click();
		await api.app.save();
		expect(saves()).toBe(before);
		api.close();

		await mount(api);
		expect(button("slide-count").textContent).toBe("1 / 2");
	});

	it("moves a slide from the Slide menu, for touch and a hidden slide list", async () => {
		const api = await edit();
		button("add-slide").click();
		button("slide-menu-toggle").click();
		expect(button("move-slide-later").disabled).toBe(true);
		button("move-slide-earlier").click();
		await api.app.save();
		expect(api.content().deck.slides[1]!.id).toBe("slide-1");
		expect(button("slide-count").textContent).toBe("1 / 2");
		button("undo").click();
		await api.app.save();
		expect(api.content().deck.slides[0]!.id).toBe("slide-1");
	});

	it("saves layout edits across slides without replacing a slide's own position or text", async () => {
		const api = await edit();
		button("add-slide").click();
		openTitleInspectorFromNewSlide(175);
		button("add-slide").click();
		button("deck-brand").click();
		const preview = document.querySelector(".slides-brand-preview")!;
		preview
			.querySelector<HTMLButtonElement>('button[aria-label$=": title"]')!
			.click();
		const x = field("Placeholder left");
		x.value = "175";
		x.dispatchEvent(new Event("change"));
		x.value = "130";
		x.dispatchEvent(new Event("change"));
		const footer = field("Footer");
		footer.value = "Working studio";
		footer.dispatchEvent(new Event("change"));
		await api.app.save();
		const deck = api.content().deck!;
		expect(
			deck.slides
				.slice(1)
				.map((slide) =>
					slide.elements.find((element) => element.type === "title"),
				),
		).toMatchObject([{ x: 175, text: "Slide-only title" }, { x: 130 }]);
		expect(deck.theme?.footer).toBe("Working studio");
		expect(document.querySelector(".slides-stage")?.textContent).toContain(
			"Working studio",
		);

		function openTitleInspectorFromNewSlide(left: number) {
			const title = document.querySelector<HTMLElement>(
				'.slides-stage [data-element-id^="title-"]',
			)!;
			title.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					button: 0,
					pointerId: 1,
				}),
			);
			document
				.querySelector(".slides-stage")!
				.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
			button("format").click();
			const input = field("X");
			input.value = String(left);
			input.dispatchEvent(new Event("change"));
			const text = field("Text");
			text.value = "Slide-only title";
			text.dispatchEvent(new Event("change"));
		}
	});
	it("keeps speaker notes in the speaker frame and follows navigation from either window", async () => {
		const api = fixture(true);
		const present = vi.fn();
		await mount({ ...api, bridge: { ...api.bridge, present } });
		button("speaker").click();
		expect(present).toHaveBeenNthCalledWith(1, true, "open");
		expect(present).toHaveBeenLastCalledWith(
			true,
			"update",
			expect.objectContaining({
				index: 0,
				notes: "Preserved notes",
				next: expect.objectContaining({
					slide: expect.objectContaining({ id: "later-0" }),
				}),
			}),
		);
		expect(document.querySelector("#presenter")?.textContent).not.toContain(
			"Preserved notes",
		);
		button("next").click();
		expect(present).toHaveBeenLastCalledWith(
			true,
			"update",
			expect.objectContaining({ index: 1 }),
		);
		window.dispatchEvent(
			new MessageEvent("message", {
				source: window.parent,
				data: { jsonrpc: "2.0", method: "tedix/present", params: { index: 0 } },
			}),
		);
		expect(document.querySelector("#position")?.textContent).toBe("1 / 31");
		button("exit").click();
		expect(present).toHaveBeenLastCalledWith(false);
	});

	it("saves skipped slides with one undo step and skips them in both presentation windows", async () => {
		const fixtureApi = fixture(true);
		const deck = fixtureApi.content().deck;
		fixtureApi.seed({ ...deck, slides: deck.slides.slice(0, 3) });
		const present = vi.fn();
		const api = { ...fixtureApi, bridge: { ...fixtureApi.bridge, present } };
		const editor = await mount(api);
		const thumb = (index: number) =>
			document.querySelectorAll<HTMLButtonElement>(".slides-thumbnail")[index]!;
		const toggle = (action: "skip-slide" | "show-slide") => {
			button("slide-menu-toggle").click();
			expect(button(action).hidden).toBe(false);
			button(action).click();
		};
		const skipped = () =>
			document.querySelectorAll(".slides-thumb[data-skipped]");
		button("mode").click();
		thumb(1).click();
		thumb(2).dispatchEvent(
			new MouseEvent("click", { bubbles: true, shiftKey: true }),
		);
		toggle("skip-slide");
		expect(skipped()).toHaveLength(2);
		button("undo").click();
		expect(skipped()).toHaveLength(0);
		thumb(1).click();
		toggle("skip-slide");
		toggle("show-slide");
		expect(skipped()).toHaveLength(0);
		toggle("skip-slide");
		await editor.app.save();
		expect(api.content().deck.slides[1]?.skipped).toBe(true);
		editor.close();
		await mount(api);
		expect(thumb(1).getAttribute("aria-label")).toContain("(skipped)");

		thumb(0).click();
		button("speaker").click();
		expect(present).toHaveBeenLastCalledWith(
			true,
			"update",
			expect.objectContaining({
				index: 0,
				slideIndices: [0, 2],
				next: expect.objectContaining({
					slide: expect.objectContaining({ id: "later-1" }),
				}),
			}),
		);
		expect(document.querySelector("#position")?.textContent).toBe("1 / 2");
		button("next").click();
		expect(document.querySelector("#position")?.textContent).toBe("2 / 2");
		button("previous").click();
		expect(document.querySelector("#position")?.textContent).toBe("1 / 2");
		button("exit").click();

		thumb(1).click();
		button("present").click();
		expect(document.querySelector("#position")?.textContent).toBe(
			"Skipped slide · 2 shown",
		);
		button("next").click();
		expect(document.querySelector("#position")?.textContent).toBe("2 / 2");
		button("exit").click();
		button("mode").click();
		thumb(0).click();
		thumb(2).dispatchEvent(
			new MouseEvent("click", { bubbles: true, shiftKey: true }),
		);
		toggle("skip-slide");
		button("present").click();
		expect(status()).toBe("All slides are skipped.");
	});

	it("pastes a slide range across workspaces with its own images and unlinked chart snapshots", async () => {
		const source = fixture();
		const original = source.content().deck!;
		const first = original.slides[0]!;
		const baseElement = first.elements[0]!;
		const originalRef = `tedix-asset:${"a".repeat(64)}`;
		const destinationRef = `tedix-asset:${"b".repeat(64)}`;
		const image = `data:image/png;base64,${"ABCD".repeat(600)}`;
		const linkedChart = {
			outputId: output.id,
			sheetId: "sales",
			chartId: "total",
		};
		source.seed({
			...original,
			slides: [
				{
					...first,
					backgroundImage: originalRef,
					elements: [
						baseElement,
						{
							...baseElement,
							type: "shape",
							id: "shape-1",
							text: "Shape label",
						},
						{
							...baseElement,
							type: "table",
							id: "table-1",
							props: { rows: [["Cell"]] },
						},
					],
				},
				{
					...first,
					id: "slide-2",
					name: "Chart slide",
					elements: [
						{
							...baseElement,
							id: "chart-1",
							type: "svg",
							src: originalRef,
							props: { sheetChart: linkedChart },
						},
					],
				},
			],
		});
		const sourceCall = source.call.getMockImplementation()!;
		source.call.mockImplementation((method, args) =>
			method === "outputs.image"
				? Promise.resolve({ dataUrl: image })
				: sourceCall(method, args),
		);
		const origin = await mount(source);
		const thumbs =
			document.querySelectorAll<HTMLButtonElement>(".slides-thumbnail");
		thumbs[0]!.click();
		thumbs[1]!.dispatchEvent(
			new MouseEvent("click", { shiftKey: true, bubbles: true }),
		);
		expect(
			[...thumbs].every(
				(thumb) => thumb.getAttribute("aria-pressed") === "true",
			),
		).toBe(true);
		let text = "";
		const originalClipboard = Object.getOwnPropertyDescriptor(
			navigator,
			"clipboard",
		);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (payload: string) => {
					text = payload;
				},
			},
		});
		try {
			button("copy-slides").click();
			await vi.waitFor(() => expect(status()).toContain("2 slides copied"));
		} finally {
			if (originalClipboard)
				Object.defineProperty(navigator, "clipboard", originalClipboard);
			else Reflect.deleteProperty(navigator, "clipboard");
		}
		expect(text).not.toContain(originalRef);
		expect(text).not.toContain(linkedChart.outputId);
		origin.close();

		const destination = fixture(false, "Destination", {
			id: "44444444-4444-4444-8444-444444444444",
			workspaceId: "33333333-3333-4333-8333-333333333333",
			title: "Destination",
		});
		const destinationCall = destination.call.getMockImplementation()!;
		destination.call.mockImplementation(async (method, args) => {
			if (method === "outputs.uploadImage")
				return { reference: destinationRef };
			if (method === "outputs.image") return { dataUrl: image };
			return destinationCall(method, args);
		});
		const { app } = await mount(destination);
		const paste = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", {
			value: { getData: () => text },
		});
		document.querySelector(".slides-stage")!.dispatchEvent(paste);
		await vi.waitFor(() => expect(status()).toContain("last saved values"));
		expect(
			destination.call.mock.calls.filter(
				([method]) => method === "outputs.uploadImage",
			),
		).toEqual([["outputs.uploadImage", { slot: "slides", dataUrl: image }]]);
		await app.save();
		const [, pasted, chartSlide] = destination.content().deck!.slides;
		expect(pasted!.id).not.toBe(first.id);
		expect(pasted).toMatchObject({
			notes: "Preserved notes",
			backgroundImage: destinationRef,
			elements: [
				{ text: "Original title" },
				{ text: "Shape label" },
				{ props: { rows: [["Cell"]] } },
			],
		});
		expect(chartSlide!.elements[0]).toMatchObject({
			src: destinationRef,
			props: { sheetChartSnapshot: true },
		});
		expect(chartSlide!.elements[0]!.props?.sheetChart).toBeUndefined();
		button("undo").click();
		await app.save();
		expect(destination.content().deck!.slides).toHaveLength(1);
	});

	it("replaces literal matches across a deck and saves one undo step", async () => {
		const api = fixture();
		const original = api.content().deck!;
		const first = original.slides[0]!;
		const title = { ...first.elements[0]!, text: "Q. q." };
		const name = "Q. slide";
		api.seed({
			...original,
			slides: [
				{ ...first, name, notes: "Q. notes", elements: [title] },
				{
					...first,
					id: "slide-2",
					elements: [
						{ ...title, id: "shape-1", type: "shape", text: "Q." },
						{
							...title,
							id: "arrow-1",
							type: "arrow",
							text: undefined,
							props: { label: "Q." },
						},
						{
							...title,
							id: "table-1",
							type: "table",
							text: undefined,
							props: { rows: [["q.", "Q!"]] },
						},
					],
				},
			],
		});
		const before = api.content().deck;
		const { app } = await mount(api);
		document.querySelector(".slides-stage")!.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "H",
				metaKey: true,
				shiftKey: true,
				bubbles: true,
			}),
		);
		const search = field("Find in presentation");
		expect(document.activeElement).toBe(search);
		search.value = "q.";
		search.dispatchEvent(new Event("input"));
		expect(document.querySelector("#find-count")?.textContent).toBe("1 of 7");
		field("Replace with").value = "$&";
		button("replace-one").click();
		expect(document.querySelector("#find-count")?.textContent).toContain(
			"1 match replaced",
		);
		button("replace-all").click();
		expect(document.querySelector("#find-count")?.textContent).toContain(
			"6 matches replaced",
		);
		await app.save();
		const [changedFirst, changedSecond] = api.content().deck!.slides;
		expect(changedFirst).toMatchObject({
			name: "$& slide",
			notes: "$& notes",
			elements: [{ text: "$& $&" }],
		});
		expect(changedSecond!.elements).toMatchObject([
			{ text: "$&" },
			{ props: { label: "$&" } },
			{ props: { rows: [["$&", "Q!"]] } },
		]);
		button("undo").click();
		await app.save();
		expect(api.content().deck?.slides[0]?.name).toBe("$& slide");
		button("undo").click();
		await app.save();
		expect(api.content().deck).toEqual(before);
	});

	it.each([
		["#cdebe4", "#000000"],
		["#182230", "#FFFFFF"],
	])(
		"opens an editable PowerPoint copy with background %s and readable text",
		async (background, foreground) => {
			const content = editableCopyContent({
				kind: "slides",
				format: "pptx",
				truncated: false,
				slides: [
					{
						title: "PowerPoint title",
						text: ["PowerPoint body"],
						background,
					},
				],
			});
			const api = fixture();
			const call = api.call.getMockImplementation()!;
			api.call.mockImplementation(async (method, args) =>
				method === "outputs.readRevision"
					? { output, revision: { revision: 3, content } }
					: call(method, args),
			);
			await mount(api);
			button("mode").click();
			const stage = document.querySelector<HTMLElement>(".slides-stage")!;
			expect(stage.style.backgroundColor).toBe(background);
			for (const type of ["title", "bullets"]) {
				const element = stage.querySelector<HTMLElement>(
					`[data-element-id="legacy-slide-1-${type}"]`,
				)!;
				expect(element.style.color).toBe(foreground);
				expect(element.textContent).toContain(
					type === "title" ? "PowerPoint title" : "PowerPoint body",
				);
			}
		},
	);

	it("saves a contained Sheet chart, refreshes in place, and keeps the last copy on access loss", async () => {
		const api = fixture();
		const call = api.call.getMockImplementation()!;
		const outputId = "33333333-3333-4333-8333-333333333333";
		const sheetChart = { outputId, sheetId: "expenses", chartId: "totals" };
		let snapshot = "tedix-asset:" + "1".repeat(64);
		let denied = false;
		api.call.mockImplementation(async (method, args) => {
			if (method === "slides.sheetChart.sheets")
				return [{ id: outputId, title: "Expenses" }];
			if (method === "slides.sheetChart.charts")
				return [{ ...sheetChart, label: "December totals" }];
			if (method === "slides.sheetChart.snapshot") {
				expect(args).toEqual(sheetChart);
				if (denied) throw new Error("Sheet access denied");
				return { src: snapshot, text: "December totals" };
			}
			return call(method, args);
		});
		await mount(api);
		button("mode").click();
		button("insert").click();
		button("insert-sheet-chart").click();
		const choose = (id: string, value: string) => {
			const select = document.querySelector<HTMLSelectElement>(`#${id}`)!;
			select.value = value;
			select.dispatchEvent(new Event("change"));
		};
		await vi.waitFor(() =>
			expect(
				document.querySelector(`#sheet-chart-file option[value="${outputId}"]`),
			).not.toBeNull(),
		);
		choose("sheet-chart-file", outputId);
		await vi.waitFor(() =>
			expect(
				document.querySelector("#sheet-chart-choice option[value='0']"),
			).not.toBeNull(),
		);
		choose("sheet-chart-choice", "0");
		button("add-sheet-chart").click();
		const savedChart = () =>
			api
				.content()
				.deck.slides[0]!.elements.find((element) => element.props?.sheetChart);
		await vi.waitFor(() =>
			expect(savedChart()).toMatchObject({
				src: snapshot,
				style: { fit: "contain" },
				props: { sheetChart },
			}),
		);
		const { id, x, y, width, height } = savedChart()!;
		const refresh = () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Refresh chart"]')!
				.click();
		snapshot = "tedix-asset:" + "2".repeat(64);
		refresh();
		await vi.waitFor(() =>
			expect(savedChart()).toMatchObject({
				id,
				x,
				y,
				width,
				height,
				src: snapshot,
			}),
		);
		denied = true;
		refresh();
		await vi.waitFor(() => expect(status()).toContain("Sheet access denied"));
		expect(savedChart()?.src).toBe(snapshot);
	});

	it("labels edited and duplicated slides after saving and preserves a custom name", async () => {
		const api = await mount(fixture(false, "Untitled slide"));
		button("mode").click();
		function editTitle(title: string) {
			document
				.querySelector(".slides-stage [data-element-id]")!
				.dispatchEvent(new Event("dblclick"));
			const input = field("Edit canvas text");
			input.value = title;
			input.dispatchEvent(new Event("input"));
			input.dispatchEvent(new Event("blur"));
		}
		const labels = () =>
			Array.from(document.querySelectorAll(".slides-thumb button"), (button) =>
				button.getAttribute("aria-label"),
			);
		const slideLabels = (index: number, label: string) =>
			["Slide", "Duplicate slide", "Delete slide"].map(
				(action) => `${action} ${index}: ${label}`,
			);

		editTitle("Winter plan");
		document
			.querySelector<HTMLButtonElement>('[data-act="duplicate"]')!
			.click();
		editTitle("Spring plan");
		const expectedLabels = [
			...slideLabels(1, "Winter plan"),
			...slideLabels(2, "Spring plan"),
		];
		expect(labels()).toEqual(expectedLabels);
		await api.app.save();
		api.close();

		const reopened = await mount(api);
		expect(labels()).toEqual(expectedLabels);
		expect(
			Array.from(
				document.querySelectorAll(".slides-thumb-caption"),
				(node) => node.textContent,
			),
		).toEqual(["Winter plan", "Spring plan"]);

		button("slide-next").click();
		button("mode").click();
		button("format").click();
		const name = field("Slide name");
		name.value = "Untitled slide";
		name.dispatchEvent(new Event("change"));
		editTitle("Revised spring plan");
		await reopened.app.save();
		reopened.close();
		await mount(api);
		expect(labels()).toEqual([
			...slideLabels(1, "Winter plan"),
			...slideLabels(2, "Untitled slide"),
		]);
	});

	it("selects a late search result and rejects positions from other revisions", async () => {
		const api = await mount(fixture(true));
		api.navigate(`${output.id}:2:30`);
		expect(stageElement().textContent).toContain("Original title");
		api.navigate(`${output.id}:3:30`);
		expect(document.querySelector(".slides-stage")?.textContent).toContain(
			"Later slide 29",
		);
	});

	it("saves a pasted image uncropped until the author chooses Cover", async () => {
		const api = await edit();
		button("add-slide").click();
		vi.spyOn(slideImageUpload, "fileToSlideImageSource").mockResolvedValue(
			"data:image/png;base64,aW1hZ2U=",
		);
		const stage = document.querySelector(".slides-stage")!;
		const pasteKey = new KeyboardEvent("keydown", {
			key: "v",
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		stage.dispatchEvent(pasteKey);
		expect(pasteKey.defaultPrevented).toBe(false);
		const clipboardData = new DataTransfer();
		clipboardData.items.add(
			new File(["image"], "chart.png", { type: "image/png" }),
		);
		stage.dispatchEvent(
			new ClipboardEvent("paste", {
				clipboardData,
				bubbles: true,
				cancelable: true,
			}),
		);
		const image = () =>
			stage.querySelector<HTMLImageElement>('img[alt="chart.png"]');
		await vi.waitFor(() => expect(image()?.style.objectFit).toBe("contain"));
		await api.app.save();
		const savedImage = () =>
			api
				.content()
				.deck?.slides[1]?.elements.find((element) => element.type === "image");
		expect(savedImage()?.style.fit).toBe("contain");

		button("format").click();
		const fit = field("Image fit");
		fit.value = "cover";
		fit.dispatchEvent(new Event("change"));
		expect(image()?.style.objectFit).toBe("cover");
		await api.app.save();
		expect(savedImage()?.style.fit).toBe("cover");
	});

	it("pastes spreadsheet cells onto the canvas as an editable table", async () => {
		const api = await edit();
		const stage = document.querySelector(".slides-stage")!;
		const clipboardData = new DataTransfer();
		clipboardData.setData("text/plain", "Week\tCount\n1\t24");
		stage.dispatchEvent(
			new ClipboardEvent("paste", {
				clipboardData,
				bubbles: true,
				cancelable: true,
			}),
		);
		await api.app.save();
		expect(
			api
				.content()
				.deck.slides[0]?.elements.find(({ type }) => type === "table")?.props
				?.rows,
		).toEqual([
			["Week", "Count"],
			["1", "24"],
		]);
	});

	it("inserts a pasted range, edits a cell, and presents the saved grid", async () => {
		const api = await edit();
		button("insert").click();
		button("insert-table").click();
		const dialog = document.querySelector<HTMLDialogElement>("#slide-table")!;
		expect(dialog.open).toBe(true);
		dialog.querySelector<HTMLTextAreaElement>("#slide-table-source")!.value =
			'Category\tTotal\tNotes\r\nTravel\t42\t"Train\nand bus"\r\nMeals\t17\t\r\n';
		button("save-table").click();
		const cell = document.querySelector(
			'.slides-stage [data-table-cell="1,1"]',
		)!;
		expect(cell.textContent).toBe("42");
		cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		expect(dialog.open).toBe(true);
		const total = field("Row 2, column 2");
		expect(document.activeElement).toBe(total);
		total.value = "48";
		button("save-table").click();
		await api.app.save();
		const expected = [
			["Category", "Total", "Notes"],
			["Travel", "48", "Train\nand bus"],
			["Meals", "17", ""],
		];
		expect(
			api
				.content()
				.deck.slides[0]?.elements.find(({ type }) => type === "table")?.props
				?.rows,
		).toEqual(expected);
		button("present").click();
		expect(
			Array.from(document.querySelectorAll("#presenter [role=row]"), (row) =>
				Array.from(row.children, (entry) => entry.textContent),
			),
		).toEqual(expected);
	});

	it("saves a line attached to a shape, follows a resize, and detaches with Alt", async () => {
		const api = fixture();
		const deck = structuredClone(api.content().deck);
		deck.slides[0]!.elements.push(
			{
				id: "shape",
				type: "shape",
				x: 600,
				y: 300,
				width: 160,
				height: 120,
				style: {},
			},
			{
				id: "line",
				type: "arrow",
				x: 900,
				y: 325,
				width: 200,
				height: 70,
				style: {},
				props: { arrowhead: "none" },
			},
		);
		api.seed(deck);
		const { app } = await mount(api);
		button("mode").click();
		const stage = document.querySelector<HTMLElement>(".slides-stage")!;
		vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(
			new DOMRect(0, 0, 1200, 675),
		);
		const element = (id: string) =>
			stage.querySelector<HTMLElement>(`[data-element-id="${id}"]`)!;
		const pointer = (
			target: HTMLElement,
			type: string,
			x: number,
			y: number,
			altKey = false,
		) =>
			target.dispatchEvent(
				new PointerEvent(type, {
					bubbles: true,
					pointerId: 1,
					button: 0,
					clientX: x,
					clientY: y,
					altKey,
				}),
			);
		const select = (id: string, x: number, y: number) => {
			pointer(element(id), "pointerdown", x, y);
			pointer(stage, "pointerup", x, y);
		};
		const grip = (handle: string) =>
			stage.querySelector<HTMLElement>(`[data-handle="${handle}"]`)!;
		const saved = () => api.content().deck.slides[0]!.elements;
		const endpoint = () =>
			slideArrowEndpoints(
				slideConnectorElements(saved()).find(({ id }) => id === "line")!,
			).from;
		select("line", 960, 360);
		pointer(grip("from"), "pointerdown", 902, 360);
		pointer(stage, "pointermove", 757, 350);
		expect(stage.querySelectorAll(".slides-connector-site")).toHaveLength(4);
		pointer(stage, "pointerup", 757, 350);
		await app.save();
		expect(
			saved().find(({ id }) => id === "line")?.props?.fromAttachment,
		).toEqual({ shapeId: "shape", side: "right" });
		expect(endpoint()).toEqual({ x: 760, y: 360 });
		select("shape", 640, 360);
		const path = () => element("line").querySelector("path")!.getAttribute("d");
		const before = path();
		pointer(grip("e"), "pointerdown", 760, 360);
		pointer(stage, "pointermove", 810, 360);
		expect(path()).not.toBe(before);
		pointer(stage, "pointerup", 810, 360);
		await app.save();
		expect(endpoint()).toEqual({ x: 810, y: 360 });
		select("line", 960, 360);
		pointer(grip("from"), "pointerdown", 810, 360);
		pointer(stage, "pointermove", 785, 350, true);
		pointer(stage, "pointerup", 785, 350, true);
		await app.save();
		expect(
			saved().find(({ id }) => id === "line")?.props?.fromAttachment,
		).toBeUndefined();
		expect(endpoint()).toEqual({ x: 785, y: 350 });
	});

	it("saves a proportional corner resize with the opposite corner anchored", async () => {
		const api = await edit();
		const stage = document.querySelector<HTMLElement>(".slides-stage")!;
		vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(
			new DOMRect(0, 0, 600, 337.5),
		);
		stageElement().dispatchEvent(
			new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }),
		);
		stage.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
		stageElement()
			.querySelector('[data-handle="nw"]')!
			.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					pointerId: 2,
					clientX: 36,
					clientY: 30,
				}),
			);
		stage.dispatchEvent(
			new PointerEvent("pointermove", {
				pointerId: 2,
				clientX: 76,
				clientY: 30,
				shiftKey: true,
			}),
		);
		stage.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2 }));
		await api.app.save();
		expect(api.content().deck!.slides[0]!.elements[0]).toMatchObject({
			x: 152,
			y: 70,
			width: 720,
			height: 90,
		});
	});

	it("posts edits before immediate iframe removal, restores them on reopen and saves them", async () => {
		vi.useFakeTimers();
		const api = await edit();
		stageElement().dispatchEvent(new Event("dblclick"));
		const input = field("Edit canvas text");
		input.value = "Immediate draft";
		input.dispatchEvent(new Event("input"));
		api.close();
		await mount(api);
		expect(stageElement().textContent).toBe("Immediate draft");
		expect(api.content().slides[0]?.title).toBe("Original title");
		await vi.advanceTimersByTimeAsync(1600);
		expect(api.content().slides[0]?.title).toBe("Immediate draft");
	});
	it("saves an inspector edit when the tab is hidden and clears the pending draft", async () => {
		vi.useFakeTimers();
		const api = await edit();
		const release = api.holdDraftWrites();
		editInspectorText("Hidden tab");
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(0);
		expect(api.content().slides[0]?.title).toBe("Hidden tab");
		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(api.draft()).toBeNull();
	});

	it.each([false, true])(
		"clears the visible presentation after source access is denied (pending draft: %s)",
		async (pendingDraft) => {
			vi.useFakeTimers();
			const api = await edit();
			const release = pendingDraft ? api.holdDraftWrites() : undefined;
			if (pendingDraft) editInspectorText("Pending draft");
			api.deny();
			api.external();
			api.notify();
			await vi.advanceTimersByTimeAsync(0);
			release?.();
			await vi.advanceTimersByTimeAsync(0);
			expect(status()).toContain("Source access denied");
			expect(api.draft()).toBeNull();
			expect(
				document.querySelector(
					".slides-stage [data-element-id], .slides-thumb",
				),
			).toBeNull();
			expect(button("present").disabled).toBe(true);
		},
	);

	it("merges after a save is refused because someone else saved first", async () => {
		const api = await edit();
		const notes = document.querySelector<HTMLTextAreaElement>("#notes")!;
		notes.value = "Late note";
		notes.dispatchEvent(new Event("change"));
		api.external();
		await api.app.save();
		await vi.waitFor(() =>
			expect(api.content().deck!.slides[0]).toMatchObject({
				notes: "Late note",
				elements: [{ text: "External title" }],
			}),
		);
	});
	it("leaves no stylesheet behind when the context has no slot", async () => {
		const before = document.head.querySelectorAll("style").length;
		const bridge = {
			call: vi.fn(async () => ({
				workspaceId: output.workspaceId,
				settings: {},
			})),
		} as unknown as SlidesClientBridge;
		await expect(
			mountSlidesClient(document.createElement("div"), bridge),
		).rejects.toThrow("Presentation slot is not configured");
		expect(document.head.querySelectorAll("style").length).toBe(before);
	});
	it("shows a plain export failure when the bridge cannot reach the server", async () => {
		const api = await mount();
		api.call.mockRejectedValueOnce(new Error("Failed to fetch"));
		document.querySelector<HTMLButtonElement>('[data-export="pptx"]')!.click();
		await vi.waitFor(() =>
			expect(status()).toBe("Could not export this presentation."),
		);
	});
	it("uses the presentation title for a PDF download name", async () => {
		const api = await mount();
		document.querySelector<HTMLButtonElement>('[data-export="pdf"]')!.click();
		await vi.waitFor(() =>
			expect(api.call).toHaveBeenCalledWith(
				"app.exportOutput",
				expect.objectContaining({
					format: "pdf",
					downloadName: "Launch canvas",
				}),
			),
		);
	});
	it("refreshes the selected title and inspector only for the trusted parent and bound output", async () => {
		const api = await edit();
		openTitleInspector();
		api.external();
		api.notify(null);
		api.notify(window.parent, "wrong");
		api.notify(window.parent, "slides", "wrong");
		expect(api.call).not.toHaveBeenCalledWith(
			"outputs.changes",
			expect.anything(),
		);
		api.notify();
		await vi.waitFor(() =>
			expect(stageElement().textContent).toBe("External title"),
		);
		expect(button("format").getAttribute("aria-expanded")).toBe("true");
		expect(field("Text").value).toBe("External title");
	});
});
