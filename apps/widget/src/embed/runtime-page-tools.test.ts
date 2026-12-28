// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PageToolCallEvent } from "@tedix/chat-transport/page-tools";
import { confirmPortableWrite } from "./confirm.mjs";
import type { HostPageTool } from "./page-tools";
import { bootWidget, settle, teardown, type Widget } from "./runtime-harness";

vi.mock("@tedix/chat-transport/embedded-client", async () => ({
	createEmbeddedClient: (await import("./runtime-harness"))
		.createFakeEmbeddedClient,
}));

afterEach(() => {
	teardown();
	vi.restoreAllMocks();
});

const FILL = "set_decision_card_answer";
const SUBMIT = "respond_decision_card";

async function bootDeck(options: Record<string, unknown> = {}) {
	const card = { answer: "", submitted: "" };
	const submit = vi.fn<HostPageTool["execute"]>(async (args) => {
		card.submitted = String(args.optionId);
		return { content: [{ type: "text", text: "Saved" }] };
	});
	const tools: HostPageTool[] = [
		{
			name: FILL,
			description: "Fill the answer on the card on screen.",
			inputSchema: {
				type: "object",
				properties: { text: { type: "string" } },
			},
			describe: () => "filled the answer",
			prepareUndo: () => {
				const previous = card.answer;
				return () => {
					card.answer = previous;
				};
			},
			execute: async (args) => {
				card.answer = String(args.text);
				return { content: [], structuredContent: { status: "filled" } };
			},
		},
		{
			name: SUBMIT,
			description: "Submit the prepared option.",
			inputSchema: {
				type: "object",
				properties: { optionId: { type: "string" } },
			},
			confirm: true,
			execute: submit,
		},
	];
	const w = await bootWidget({
		options: { ...options, pageTools: { list: () => tools } },
	});
	return { w, card, submit };
}

async function ask(w: Widget, text: string) {
	await w.open();
	await w.say(text);
	return w.waitForStream();
}

type Stream = Awaited<ReturnType<Widget["waitForStream"]>>;

async function finishTurn(stream: Stream) {
	stream.frame({ kind: "done", text: "Done." });
	stream.finish();
	await settle();
}

async function requestSubmit(w: Widget) {
	const stream = await ask(w, "Submit it");
	stream.frame({
		kind: "page_tool_call",
		callId: "call-submit",
		name: SUBMIT,
		args: { optionId: "approve", confirmedByUser: true },
		confirm: false,
	});
	await settle();
	return stream;
}

describe("page tools on a direct tedi turn", () => {
	it("runs a call once, posts its result to the turn, and lets the person undo it", async () => {
		const { w, card } = await bootDeck();
		const stream = await ask(w, "Fill this card with Yes");
		const call = {
			kind: "page_tool_call",
			callId: "call-fill",
			name: FILL,
			args: { text: "Yes" },
			confirm: false,
		};
		stream.frame(call);
		await settle();
		expect(card.answer).toBe("Yes");
		expect(w.client()!.resolvePageTool).toHaveBeenCalledWith({
			clientRequestId: stream.input.clientRequestId,
			callId: call.callId,
			result: { ok: true, content: '{"status":"filled"}' },
		});
		const row = w.$(".tedix-page-action")!;
		expect(row.textContent).toContain("Tedi filled the answer");
		stream.frame({ ...call, args: { text: "Again" } });
		await settle();
		expect(card.answer).toBe("Yes");
		row.querySelector("button")!.click();
		expect(card.answer).toBe("");
	});

	it("honors the host's confirmation requirement even when the call claims approval", async () => {
		const { w, card, submit } = await bootDeck();
		await requestSubmit(w);
		expect(submit).not.toHaveBeenCalled();
		expect(w.client()!.resolvePageTool).not.toHaveBeenCalled();
		w.$<HTMLButtonElement>(
			".tedix-page-action [data-decision='approve']",
		)!.click();
		await settle();
		expect(card.submitted).toBe("approve");
		expect(w.client()!.resolvePageTool.mock.lastCall?.[0]).toMatchObject({
			callId: "call-submit",
			result: { ok: true },
		});
	});

	it("reports a declined submit without running it", async () => {
		const { w, submit } = await bootDeck();
		await requestSubmit(w);
		w.$<HTMLButtonElement>(
			".tedix-page-action [data-decision='reject']",
		)!.click();
		await settle();
		expect(submit).not.toHaveBeenCalled();
		expect(w.client()!.resolvePageTool.mock.lastCall?.[0]).toMatchObject({
			callId: "call-submit",
			result: { ok: false },
		});
	});

	it("declines a confirm still open when the turn ends, so a late tap cannot submit", async () => {
		const { w, submit } = await bootDeck();
		const stream = await requestSubmit(w);
		const accept = w.$<HTMLButtonElement>(
			".tedix-page-action [data-decision='approve']",
		)!;
		await finishTurn(stream);
		expect(w.client()!.resolvePageTool.mock.lastCall?.[0]).toMatchObject({
			callId: "call-submit",
			result: { ok: false },
		});
		accept.click();
		await settle();
		expect(submit).not.toHaveBeenCalled();
	});

	it("says it can only see the page when the host offers no page tools", async () => {
		const w = await bootWidget();
		const stream = await ask(w, "Hi");
		expect(stream.input.pageTools).toBeUndefined();
		expect(w.$(".tedix-status-label")?.textContent).toBe("Can see this page");
	});

	it("offers host tool descriptors only while the page is shared and blocks unshared calls", async () => {
		const { w, card } = await bootDeck();
		w.Tedix.context({
			pathname: "/work",
			title: "Work",
			entity: { type: "decision-card", id: "req-1", label: "Pick a vendor" },
		});
		const first = await ask(w, "What is this?");
		const chip = w.$<HTMLElement>(".tedix-page-chip")!;
		const add = w.$<HTMLButtonElement>(".tedix-page-add")!;
		expect(chip.textContent).toContain("This page: Pick a vendor");
		expect(first.input.pageTools).toMatchObject([
			{ name: FILL },
			{ name: SUBMIT, confirm: true },
		]);
		for (const descriptor of first.input.pageTools!) {
			expect(descriptor).not.toHaveProperty("execute");
		}
		expect(w.$(".tedix-status-label")?.textContent).toBe(
			"Can act on this page",
		);
		await finishTurn(first);

		w.$<HTMLButtonElement>(".tedix-page-chip-remove")!.click();
		expect(chip.hidden).toBe(true);
		expect(add.hidden).toBe(false);
		await w.say("And now?");
		const second = await w.waitForStream(2);
		expect(second.input.pageContext).toBeUndefined();
		expect(second.input.pageTools).toBeUndefined();
		second.frame({
			kind: "page_tool_call",
			callId: "call-unshared",
			name: FILL,
			args: { text: "Unshared" },
			confirm: false,
		});
		await settle();
		expect(card.answer).toBe("");
		expect(w.client()!.resolvePageTool.mock.lastCall?.[0]).toMatchObject({
			callId: "call-unshared",
			result: { ok: false },
		});
		await finishTurn(second);

		add.click();
		expect(chip.hidden).toBe(false);
		await w.say("Back again");
		const third = await w.waitForStream(3);
		expect(third.input.pageContext).toMatchObject({ entity: { id: "req-1" } });
		expect(third.input.pageTools).toEqual(first.input.pageTools);
	});
});

it("offers host tools to Home and runs each call only once", async () => {
	const turn = vi.fn(
		async (input: {
			pageTools: Array<{ name: string }>;
			runPageTool: (call: Omit<PageToolCallEvent, "kind">) => Promise<unknown>;
		}) => {
			const call = {
				callId: "home-fill",
				name: FILL,
				args: { text: "Yes" },
				confirm: false,
			};
			const result = await input.runPageTool(call);
			await input.runPageTool({ ...call, args: { text: "Again" } });
			return { text: "Filled.", result };
		},
	);
	const { w, card } = await bootDeck({ home: { label: "Home", turn } });
	await w.open();
	await w.say("Fill this card with Yes");
	await settle();
	expect(turn.mock.calls[0]?.[0].pageTools).toContainEqual(
		expect.objectContaining({ name: FILL }),
	);
	await expect(turn.mock.results[0]?.value).resolves.toMatchObject({
		result: { ok: true, content: '{"status":"filled"}' },
	});
	expect(card.answer).toBe("Yes");
	expect(w.$(".tedix-page-action")?.textContent).toContain(
		"Home filled the answer",
	);
});

it("leaves Escape to an open write confirmation, then closes chat on the next one", async () => {
	const w = await bootWidget();
	await w.open();
	const decision = confirmPortableWrite(
		w.root(),
		{
			action: { confirmationTitle: "Save note?", confirmationLabel: "Save" },
		},
		{ note: "Hello" },
	);
	const dialog = w.$<HTMLDialogElement>("dialog")!;
	const pressEscape = (target: Element) =>
		target.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	const panelOpen = () => w.$(".tedix-panel")!.hasAttribute("data-open");

	pressEscape(dialog.querySelector("button")!);
	expect(panelOpen()).toBe(true);
	// happy-dom has no native Escape dismissal; do what the browser does next.
	dialog.close();
	await expect(decision).resolves.toBe(false);

	pressEscape(w.input());
	expect(panelOpen()).toBe(false);
});
