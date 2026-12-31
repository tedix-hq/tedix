import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import type { PresentationContent } from "@tedix/api-contract/schemas/os-output-content";
import { projectDeck } from "@tedix/api-contract/utils/os-output-content";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { projectPresentationDeck } from "@tedix/api-contract/utils/presentation-patch";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { mountSlidesClient } from "./slides-client";
import type { SlidesClientBridge } from "./slides-context";
import { createSlideTexts, slideTextKey } from "./slides-text-merge";

const projections = { presentationSlides: projectPresentationDeck };
const workspaceId = "11111111-1111-4111-8111-111111111111";
const output = {
	id: "22222222-2222-4222-8222-222222222222",
	workspaceId,
	title: "Launch",
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let opened = 0;
const cleanups: (() => void)[] = [];
beforeAll(() => {
	// All tabs live in one page here; none may take another's focus.
	vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(() => {});
});
afterAll(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
});

/** One stored presentation, saved as the server does, and the tabs that show it. */
function workspace(text: string, more = false) {
	const revisions = [
		projectDeck({
			width: 1200,
			height: 675,
			activeSlideId: "slide-1",
			slides: [
				{
					id: "slide-1",
					name: "One",
					layout: "title-content",
					background: "#ffffff",
					elements: [
						{
							id: "title-1",
							type: "title",
							x: 72,
							y: 60,
							width: 800,
							height: 100,
							text,
							style: {},
						},
					],
				},
			],
		}),
	];
	const [first] = revisions[0]!.deck.slides;
	if (more)
		revisions[0]!.deck.slides.push({
			...structuredClone(first!),
			id: "slide-2",
			name: "Two",
		});
	const slots: string[] = [];
	const at = (revision: number) => structuredClone(revisions[revision - 1]!);
	const notify = async () => {
		const revision = revisions.length;
		await wait(15);
		for (const slot of slots)
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: {
						jsonrpc: "2.0",
						method: "tedix/outputs-changed",
						params: { outputs: [{ slot, outputId: output.id, revision }] },
					},
				}),
			);
	};
	async function open(name: string, held?: Promise<void>) {
		let gate = held;
		let reads = 0;
		const slot = `${name} ${++opened}`;
		slots.push(slot);
		let offline = false;
		const call = async (method: string, args?: unknown): Promise<unknown> => {
			const input = args as {
				revision?: number;
				baseRevision: number;
				sinceRevision: number;
				patch: OutputPatch;
			};
			if (method === "context")
				return {
					workspaceId,
					role: "owner",
					settings: { slot },
					grants: [{ slot, operations: ["outputs.read", "outputs.write"] }],
				};
			if (method.startsWith("app.draft.")) return null;
			await wait(20);
			if (offline) throw new Error("offline");
			const current = revisions.length;
			if (method === "outputs.readRevision" || method === "outputs.changes") {
				const revision = input.revision ?? current;
				// The answer is what was stored when the read got there.
				const answer =
					method === "outputs.readRevision"
						? { output, revision: { revision, content: at(revision) } }
						: {
								output,
								revision: { revision: current, createdByKind: "user" },
								patch: diffOutputContent(at(input.sinceRevision), at(current)),
							};
				reads++;
				await gate;
				return answer;
			}
			if (method !== "outputs.patch") throw new Error(method);
			const base = at(input.baseRevision);
			const mine = applyOutputPatch(base, input.patch, projections);
			const merged =
				input.baseRevision === current
					? { ok: true as const, content: mine }
					: mergeOutputContent(base, mine, at(current), projections);
			if (!merged.ok)
				throw Object.assign(new Error("A newer revision has been saved"), {
					code: "revision_conflict",
				});
			revisions.push(merged.content as PresentationContent);
			const revision = revisions.length;
			void notify();
			await wait(20);
			return {
				output,
				revision: { revision },
				catchUp: diffOutputContent(mine, merged.content),
			};
		};
		const root = document.createElement("div");
		document.body.append(root);
		const mounting = mountSlidesClient(root, {
			call,
		} as unknown as SlidesClientBridge).then((app) => {
			cleanups.push(() => {
				app.destroy();
				root.remove();
			});
			root
				.querySelector<HTMLButtonElement>('#mode[aria-pressed="false"]')
				?.click();
		});
		// A tab opened on a held read is shown once the read is let go.
		if (!held) await mounting;
		const box = () =>
			root.querySelector<HTMLElement>(
				'.slides-stage [data-element-id="title-1"]',
			)!;
		return {
			root,
			mounting,
			get reads() {
				return reads;
			},
			/** Keep later reads from answering until the returned function is called. */
			hold() {
				let release = () => {};
				gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				return () => {
					gate = undefined;
					release();
				};
			},
			offline: (on: boolean) => {
				offline = on;
				if (!on) window.dispatchEvent(new Event("online"));
			},
			get text() {
				return box().querySelector("textarea")?.value ?? box().textContent;
			},
			get status() {
				return root.querySelector(".editor-save-status")?.textContent;
			},
			get question() {
				return root.querySelector(".slides-updates")?.textContent;
			},
			/** Open the box for writing, with the caret at its end or all text selected. */
			write(select?: "all") {
				box().dispatchEvent(new Event("dblclick"));
				const input = box().querySelector("textarea")!;
				input.setSelectionRange(
					select ? 0 : input.value.length,
					input.value.length,
				);
			},
			/** Type at the caret, letter by letter. */
			async type(
				value: string,
				pause: number,
				input = box().querySelector("textarea")!,
			) {
				for (const letter of value) {
					const { selectionStart: at, selectionEnd: end } = input;
					// Setting the value moves the caret, unlike typing.
					input.value =
						input.value.slice(0, at) + letter + input.value.slice(end);
					input.setSelectionRange(at + 1, at + 1);
					input.dispatchEvent(new Event("input"));
					await wait(pause);
				}
			},
			done: () =>
				box().querySelector("textarea")?.dispatchEvent(new Event("blur")),
		};
	}
	/** Someone else's save from outside these tabs, announced to them. */
	async function save(title: string) {
		const next = at(revisions.length);
		next.deck.slides[0]!.elements[0]!.text = title;
		revisions.push(next);
		await notify();
	}
	return { open, save, deck: () => revisions.at(-1)!.deck };
}

const sentences = ["Alpha river in September", "Bravo garden in December"];

describe.concurrent("two people in one presentation", () => {
	it.each([
		["at the end of a text", "Plan: ", false],
		["in an empty box", "", false],
		["while one of them is offline", "Plan: ", true],
	])(
		"keeps two sentences whole that are typed at one caret %s",
		async (_, before, offline) => {
			const file = workspace(before);
			const a = await file.open("left");
			const b = await file.open("right");
			for (const tab of [a, b]) tab.write();
			b.offline(offline);
			await Promise.all([
				a.type(sentences[0]!, 60),
				wait(10).then(() => b.type(sentences[1]!, 65)),
			]);
			if (offline) {
				await wait(400);
				expect(b.status).not.toBe("Saved");
				b.offline(false);
			}
			const both = [sentences, sentences.toReversed()].map(
				(parts) => before + parts.join(""),
			);
			const stored = () => file.deck().slides[0]!.elements[0]!.text;
			await vi.waitFor(
				() => {
					expect(both).toContain(stored());
					expect([a.text, b.text]).toEqual([stored(), stored()]);
					expect([a.status, b.status]).toEqual(["Saved", "Saved"]);
				},
				{ timeout: 5_000 },
			);
			expect([a.question, b.question]).toEqual(["", ""]);
			for (const tab of [a, b]) tab.done();
			const again = await file.open("reopened");
			expect(again.text).toBe(stored());
		},
		15_000,
	);

	it("shows a save announced while the one before it is being read", async () => {
		const file = workspace("Plan");
		const tab = await file.open("watching");
		const release = tab.hold();
		const before = tab.reads;
		await file.save("First save");
		await vi.waitFor(() => expect(tab.reads).toBeGreaterThan(before));
		await file.save("First save, then second");
		release();
		await vi.waitFor(() => expect(tab.text).toBe("First save, then second"));
	});

	it("shows a save announced while the presentation is first being read", async () => {
		const file = workspace("Plan");
		let release = () => {};
		const tab = await file.open(
			"opening",
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		await vi.waitFor(() => expect(tab.reads).toBe(1));
		await file.save("Saved while opening");
		release();
		await tab.mounting;
		await vi.waitFor(() => expect(tab.text).toBe("Saved while opening"));
	});

	it("keeps two sentences whole when one is typed over the selected text", async () => {
		const file = workspace("Untitled slide");
		const a = await file.open("left");
		const b = await file.open("right");
		a.write();
		b.write("all");
		await Promise.all([a.type(sentences[0]!, 40), b.type(sentences[1]!, 45)]);
		await vi.waitFor(
			() => {
				const { text } = file.deck().slides[0]!.elements[0]!;
				for (const sentence of sentences) expect(text).toContain(sentence);
				expect([a.text, b.text]).toEqual([text, text]);
			},
			{ timeout: 5_000 },
		);
	}, 15_000);

	it("leaves the caret behind a word that someone else's text now touches", () => {
		const deck = (text: string) =>
			({
				slides: [{ id: "s", elements: [{ id: "e", text }] }],
			}) as unknown as OsPresentationDeck;
		const mine = "  Alpha in Sep";
		// They also changed another place, so this is no single addition.
		const latest = deck(" Alpha in SepBravo");
		const { open } = createSlideTexts().merge(deck(mine), latest, latest, {
			key: slideTextKey("s", "e", "text"),
			start: mine.length,
			end: mine.length,
		});
		expect(open).toMatchObject({
			start: mine.length - 1,
			end: mine.length - 1,
		});
	});

	it("keeps a slide someone writes on while another person deletes it", async () => {
		const file = workspace("Plan: ", true);
		const a = await file.open("left");
		const b = await file.open("right");
		a.write();
		const typing = a.type(sentences[0]!, 50);
		await wait(500);
		b.root
			.querySelector<HTMLButtonElement>(
				'.slides-thumb[data-slide-id="slide-1"] [data-act=delete]',
			)!
			.click();
		await typing;
		await vi.waitFor(
			() => {
				const { slides } = file.deck();
				expect(slides.map(({ id }) => id)).toEqual(["slide-1", "slide-2"]);
				expect(slides[0]!.elements[0]!.text).toBe(`Plan: ${sentences[0]}`);
				expect([a.status, b.status]).toEqual(["Saved", "Saved"]);
			},
			{ timeout: 5_000 },
		);
		expect(a.root.textContent).toContain("Someone else deleted slide 1");
	}, 15_000);

	it("lets the last color and position count, and keeps both people's notes", async () => {
		const file = workspace("Plan");
		const a = await file.open("left");
		const b = await file.open("right");
		const notes = (tab: typeof a) =>
			tab.root.querySelector<HTMLTextAreaElement>(
				"textarea.slides-notes, #notes",
			)!;
		const nudge = (tab: typeof a, key: string) => {
			const node = tab.root.querySelector<HTMLElement>(
				'.slides-stage [data-element-id="title-1"]',
			)!;
			node.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
			node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
		};
		nudge(a, "ArrowRight");
		nudge(b, "ArrowLeft");
		await Promise.all([
			a.type("alpha note", 30, notes(a)),
			b.type("bravo note", 32, notes(b)),
		]);
		const slide = () => file.deck().slides[0]!;
		await vi.waitFor(
			() => {
				expect(["alpha notebravo note", "bravo notealpha note"]).toContain(
					slide().notes,
				);
				expect([a.status, b.status]).toEqual(["Saved", "Saved"]);
			},
			{ timeout: 5_000 },
		);
		expect(slide().elements[0]!.x).not.toBe(72);
		expect([a.question, b.question]).toEqual(["", ""]);
	}, 15_000);
});
