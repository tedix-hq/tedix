import { createNumberFormatters } from "@/lib/format";
import { createDateFormatter } from "@/lib/time";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { mountSlidesClient } from "./slides-client";
import type { SlidesClientBridge } from "./slides-context";
import {
	projectDeck,
	type PresentationContent,
} from "@tedix/api-contract/utils/os-output-content";
import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { projectPresentationDeck } from "@tedix/api-contract/utils/presentation-patch";

const projections = { presentationSlides: projectPresentationDeck };

const workspaceId = "11111111-1111-4111-8111-111111111111",
	outputId = "22222222-2222-4222-8222-222222222222";
const cleanup: Array<() => void> = [];
afterEach(() => {
	vi.useRealTimers();
	cleanup.splice(0).forEach((fn) => fn());
	document.body.replaceChildren();
	vi.restoreAllMocks();
});
const button = (id: string) =>
	document.querySelector<HTMLButtonElement>(`#${id}`)!;
const field = (label: string) =>
	document.querySelector<
		HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
	>(`[aria-label="${label}"]`)!;
const status = () => document.querySelector(".slides-status")?.textContent;
const stage = () => document.querySelector<HTMLElement>(".slides-stage")!;
const stageElement = (id = "title-1") =>
	document.querySelector<HTMLElement>(
		`.slides-stage [data-element-id="${id}"]`,
	)!;
const format = () => {
	if (button("format").getAttribute("aria-expanded") !== "true")
		button("format").click();
};
const change = (label: string, value: string) => {
	field(label).value = value;
	field(label).dispatchEvent(new Event("change"));
};
const press = (id = "title-1", x = 100, y = 80, pointerId = 1) =>
	stageElement(id).dispatchEvent(
		new PointerEvent("pointerdown", {
			bubbles: true,
			button: 0,
			pointerId,
			clientX: x,
			clientY: y,
		}),
	);
const release = (pointerId = 1) =>
	stage().dispatchEvent(new PointerEvent("pointerup", { pointerId }));
const clickElement = (id = "title-1") => {
	press(id);
	release();
};
function fixture(role = "owner", write = true) {
	let denied = false,
		failures = 0;
	let draftGate: Promise<void> | undefined;
	let releaseDraft: (() => void) | undefined;
	let revision = 3,
		draft: { revision: number; content: PresentationContent } | null = null;
	// Who saved the newest revision: a person, or an agent.
	let savedBy = "user";
	let content = projectDeck({
		width: 1200,
		height: 675,
		activeSlideId: "slide-1",
		theme: { headingFont: "Georgia", bodyFont: "Arial" },
		slides: [
			{
				id: "slide-1",
				name: "One",
				layout: "title-content",
				background: "linear-gradient(120deg, #ffffff, #ddeeff)",
				backgroundImage: "data:image/png;base64,aGVsbG8=",
				dotGridOpacity: 0.1,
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
						style: { fontSize: 46, fontFamily: "Georgia", color: "#123456" },
					},
					{
						id: "artwork",
						type: "card",
						x: 100,
						y: 240,
						width: 350,
						height: 180,
						props: {
							title: "Artwork",
							body: "Keep this",
							tone: "accent",
							kind: "rectangle",
						},
						style: { borderRadius: 22, background: "#ffeecc" },
					},
				],
			},
			{
				id: "slide-2",
				name: "Two",
				layout: "blank",
				background: "#eeeeee",
				elements: [],
				notes: "Second notes",
			},
		],
	});
	// What the server holds at each revision a client has read or saved.
	const stored = new Map<number, PresentationContent>();
	const result = () => {
		stored.set(revision, content);
		return {
			output: { id: outputId, workspaceId, title: "Launch canvas" },
			revision: { revision, content: structuredClone(content) },
		};
	};
	const call = vi.fn(
		async (method: string, args?: unknown): Promise<unknown> => {
			const input = args as {
				slot: string;
				content: PresentationContent;
				revision: number;
				expectedRevision: number;
				baseRevision: number;
				sinceRevision: number;
				patch: OutputPatch;
				method: string;
			};
			if (method === "context")
				return {
					workspaceId,
					role,
					settings: { slot: "slides" },
					grants: [
						{
							slot: "slides",
							operations: write
								? ["outputs.read", "outputs.write"]
								: ["outputs.read"],
						},
					],
				};
			if (denied && method !== "app.draft.clear")
				throw new Error("Source access denied");
			if (method === "app.draft.read") return structuredClone(draft);
			if (method === "app.draft.write") {
				await draftGate;
				draft = structuredClone({
					revision: input.revision,
					content: input.content,
				});
				return null;
			}
			if (method === "app.draft.clear") {
				draft = null;
				return null;
			}
			if (method === "app.call" && input.method === "readPresentation")
				return result();
			if (method === "outputs.readRevision") {
				if (input.revision === undefined) return result();
				const older = stored.get(input.revision);
				if (!older) throw new Error("Output revision not found");
				return {
					output: result().output,
					revision: {
						revision: input.revision,
						content: structuredClone(older),
					},
				};
			}
			if (method === "outputs.patch") {
				if (failures-- > 0) throw new Error("Network unreachable");
				if (input.slot !== "slides" || input.baseRevision !== revision)
					throw Object.assign(new Error("Revision conflict"), {
						code: "revision_conflict",
					});
				// Only the changed parts arrive; the server applies them to its copy.
				const sent = applyOutputPatch(content, input.patch, projections);
				const parsed = OsOutputContentSchema.parse(sent);
				if (parsed.kind !== "presentation")
					throw new Error("Wrong content kind");
				content = parsed;
				revision++;
				stored.set(revision, content);
				return {
					output: result().output,
					revision: { revision },
					mergedWith: null,
					catchUp: diffOutputContent(sent, parsed),
				};
			}
			if (method === "outputs.changes") {
				const since = stored.get(input.sinceRevision);
				return {
					output: result().output,
					revision: { revision, createdByKind: savedBy },
					patch: since ? diffOutputContent(since, content) : null,
					...(since ? {} : { content: structuredClone(content) }),
				};
			}
			if (method === "outputs.replace")
				throw new Error("The editor must not send the whole presentation");
			if (method === "app.exportOutput") {
				if (input.expectedRevision !== revision)
					throw new Error("Export revision conflict");
				return { revision, format: "pptx", filename: "Launch.pptx" };
			}
			if (method === "app.call" && input.method === "exportOutline")
				return {
					title: "Launch canvas",
					mimeType: "text/markdown",
					text: content.slides[0]?.title,
				};
			if (method === "app.download") return { filename: "Launch.md" };
			throw new Error(`Unexpected method: ${method}`);
		},
	);
	return {
		bridge: {
			call,
			format: {
				...createNumberFormatters(() => "en-US"),
				date: createDateFormatter(
					() => "en-US",
					() => "UTC",
				).format,
			},
		} as SlidesClientBridge,
		call,
		result,
		draft: () => draft,
		holdDraftWrites() {
			draftGate = new Promise((resolve) => {
				releaseDraft = resolve;
			});
			return () => {
				releaseDraft?.();
				draftGate = undefined;
			};
		},
		failSaves(count: number) {
			failures = count;
		},
		saves: () =>
			call.mock.calls.filter(([method]) => method === "outputs.patch").length,
		patches: () =>
			call.mock.calls
				.filter(([method]) => method === "outputs.patch")
				.map(([, args]) => (args as { patch: OutputPatch }).patch),
		draftWrites: () =>
			call.mock.calls.filter(([method]) => method === "app.draft.write").length,
		seedDraft(basis: number, text: string) {
			draft = structuredClone({ revision: basis, content });
			draft.content.deck!.slides[0]!.elements[0]!.text = text;
		},
		load(next: PresentationContent) {
			content = next;
		},
		deny() {
			denied = true;
		},
		externalDeck(
			change: (
				deck: NonNullable<PresentationContent["deck"]>,
			) => NonNullable<PresentationContent["deck"]>,
		) {
			savedBy = "user";
			revision++;
			content = { ...content, deck: change(structuredClone(content.deck!)) };
		},
		external(by = "user", text = "External title") {
			savedBy = by;
			revision++;
			content = {
				...content,
				deck: {
					...content.deck!,
					slides: content.deck!.slides.map((slide, index) =>
						index === 0
							? {
									...slide,
									elements: slide.elements.map((element) =>
										element.id === "title-1" ? { ...element, text } : element,
									),
								}
							: slide,
					),
				},
			};
		},
		notify(
			source: MessageEventSource | null = window.parent,
			slot = "slides",
			id = outputId,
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
async function mount(
	role = "owner",
	write = true,
	prepare?: (api: ReturnType<typeof fixture>) => void,
	view: "view" | "edit" = "edit",
) {
	document.body.innerHTML = '<div id="app"></div>';
	const api = fixture(role, write);
	prepare?.(api);
	const app = await mountSlidesClient(
		document.getElementById("app")!,
		api.bridge,
	);
	cleanup.push(() => app.destroy());
	// Most tests edit: switch out of the view mode a presentation opens in.
	if (view !== "view") {
		const mode = document.querySelector<HTMLButtonElement>("#mode");
		if (mode && !mode.hidden && mode.getAttribute("aria-pressed") !== "true")
			mode.click();
	}
	return { ...api, app };
}

describe("portable Slides canvas", () => {
	it("posts edits before immediate iframe removal, restores them on reopen and saves them", async () => {
		const api = await mount();
		stageElement().dispatchEvent(new Event("dblclick"));
		const input = field("Edit canvas text") as HTMLTextAreaElement;
		input.value = "Immediate draft";
		input.dispatchEvent(new Event("input"));
		expect(api.call).toHaveBeenCalledWith(
			"app.draft.write",
			expect.objectContaining({
				revision: 3,
				content: expect.objectContaining({ kind: "presentation" }),
			}),
		);
		api.app.destroy();
		vi.useFakeTimers();
		document.body.innerHTML = '<div id="app"></div>';
		const reopened = await mountSlidesClient(
			document.getElementById("app")!,
			api.bridge,
		);
		cleanup.push(() => reopened.destroy());
		expect(stageElement().textContent).toBe("Immediate draft");
		expect(api.saves()).toBe(0);
		await vi.advanceTimersByTimeAsync(1600);
		expect(api.result().revision.content.slides[0]?.title).toBe(
			"Immediate draft",
		);
		expect(api.draft()).toBeNull();
	});
	it("saves when the tab is hidden", async () => {
		const api = await mount();
		clickElement();
		format();
		change("Text", "Hidden tab");
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.waitFor(() =>
			expect(api.result().revision.content.slides[0]?.title).toBe("Hidden tab"),
		);
	});
	it.each(["save", "denial"] as const)(
		"clears drafts after all pending write receipts on %s",
		async (action) => {
			const api = await mount(),
				release = api.holdDraftWrites();
			clickElement();
			format();
			change("Text", "Pending draft");
			if (action === "save") void api.app.save();
			else {
				api.deny();
				api.external();
				api.notify();
			}
			await Promise.resolve();
			await Promise.resolve();
			expect(
				api.call.mock.calls.some(([method]) => method === "app.draft.clear"),
			).toBe(false);
			release();
			await vi.waitFor(() =>
				expect(
					api.call.mock.calls.some(([method]) => method === "app.draft.clear"),
				).toBe(true),
			);
			expect(api.draft()).toBeNull();
			if (action === "save")
				expect(api.result().revision.content.slides[0]?.title).toBe(
					"Pending draft",
				);
		},
	);

	it("keeps inline text through someone else's save and asks before overwriting the same part", async () => {
		const api = await mount();
		const target = stageElement();
		clickElement();
		expect(stageElement()).toBe(target);
		target.dispatchEvent(new Event("dblclick"));
		const input = field("Edit canvas text") as HTMLTextAreaElement;
		input.value = "My uncommitted draft";
		input.dispatchEvent(new Event("input"));
		api.external();
		api.notify();
		await Promise.resolve();
		expect(field("Edit canvas text")).toBe(input);
		expect(input.value).toBe("My uncommitted draft");
		input.dispatchEvent(new FocusEvent("blur"));
		const updates = document.querySelector<HTMLElement>(".slides-updates")!;
		await vi.waitFor(() =>
			expect(updates.textContent).toContain("same parts you are editing"),
		);
		expect(updates.textContent).not.toMatch(/\d/);
		expect(stageElement().textContent).toBe("My uncommitted draft");
		expect(api.draft()?.content.deck!.slides[0]!.elements[0]!.text).toBe(
			"My uncommitted draft",
		);
		expect(api.saves()).toBe(0);
		Array.from(updates.querySelectorAll("button"))
			.find((option) => option.textContent === "Keep mine")!
			.click();
		await vi.waitFor(() =>
			expect(api.result().revision.content.slides[0]?.title).toBe(
				"My uncommitted draft",
			),
		);
		expect(updates.textContent).toBe("");
		expect(api.call).toHaveBeenCalledWith(
			"outputs.patch",
			expect.objectContaining({ baseRevision: 4 }),
		);
	});
	it("merges after a save is refused because someone else saved first", async () => {
		const api = await mount();
		const notes = document.querySelector<HTMLTextAreaElement>("#notes")!;
		notes.value = "Late note";
		notes.dispatchEvent(new Event("change"));
		api.external();
		await api.app.save();
		await vi.waitFor(() =>
			expect(api.result().revision.content.deck!.slides[0]!.notes).toBe(
				"Late note",
			),
		);
		expect(
			api.result().revision.content.deck!.slides[0]!.elements[0],
		).toMatchObject({ text: "External title" });
		expect(status()).not.toContain("conflict");
	});
	it("clears the visible canvas and disables presentation after source authority is denied", async () => {
		const api = await mount();
		api.deny();
		api.external();
		api.notify();
		await vi.waitFor(() => expect(status()).toContain("Source access denied"));
		expect(
			document.querySelectorAll(".slides-stage [data-element-id]"),
		).toHaveLength(0);
		expect(document.querySelectorAll(".slides-thumb")).toHaveLength(0);
		expect(button("present").disabled).toBe(true);
		expect(button("more").disabled).toBe(true);
		expect(button("insert").disabled).toBe(true);
	});
	it("shows a plain export failure when the bridge cannot reach the server", async () => {
		const api = await mount();
		api.call.mockRejectedValueOnce(new Error("Failed to fetch"));
		document.querySelector<HTMLButtonElement>('[data-export="pptx"]')!.click();
		await vi.waitFor(() =>
			expect(status()).toBe("Could not export this presentation."),
		);
	});
	it("refreshes clean canvases only for the trusted parent and bound output", async () => {
		const api = await mount();
		api.external();
		api.notify(null);
		api.notify(window.parent, "wrong");
		api.notify(window.parent, "slides", "wrong");
		expect(stageElement().textContent).toBe("Original title");
		api.notify();
		await vi.waitFor(() =>
			expect(stageElement().textContent).toBe("External title"),
		);
	});
});
