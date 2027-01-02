import { afterEach, expect, test } from "bun:test";
import { isSecretField } from "@tedix/api-contract/utils/browser-secret-field";
import { Window } from "happy-dom";
import { operatePage } from "./browser-page";

const SCREEN = 600;
const LINE = 20;
const before = new Map<string, PropertyDescriptor | undefined>();
afterEach(() => {
	for (const [name, value] of before)
		if (value) Object.defineProperty(globalThis, name, value);
		else Reflect.deleteProperty(globalThis, name);
	before.clear();
});

/** An inbox with one line and one button per message, scrolled by `top`. */
function inbox(messages: number, top = 0) {
	const window = new Window({ url: "https://mail.example/" });
	const { document } = window;
	document.body.innerHTML = Array.from(
		{ length: messages },
		(_, at) =>
			`<p data-at="${at}">Message ${at} ${"about the plan ".repeat(5)}</p><button data-at="${at}">Open ${at}</button>`,
	).join("");
	// happy-dom has no layout: every message takes one line.
	const place = (node: { parentElement?: unknown } | null) => {
		const at = Number(
			(node as unknown as Element | null)
				?.closest("[data-at]")
				?.getAttribute("data-at"),
		);
		const y = at * LINE - top;
		return { top: y, bottom: y + LINE, left: 0, right: 100 };
	};
	Object.assign(window.HTMLElement.prototype, {
		checkVisibility: () => true,
		getClientRects: () => [{}],
		getBoundingClientRect(this: Element) {
			return place(this as never);
		},
	});
	document.createRange = () => {
		let inside: { parentElement: unknown };
		return {
			selectNodeContents: (node: { parentElement: unknown }) => {
				inside = node;
			},
			getBoundingClientRect: () => place(inside.parentElement as never),
		} as never;
	};
	const page = {
		document,
		location: window.location,
		innerHeight: SCREEN,
		innerWidth: 800,
		NodeFilter: window.NodeFilter,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		HTMLSelectElement: window.HTMLSelectElement,
		getComputedStyle: window.getComputedStyle.bind(window),
		targets: undefined,
		counted: undefined,
		epoch: undefined,
		passwords: undefined,
	};
	for (const [name, value] of Object.entries(page)) {
		if (!before.has(name))
			before.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			value,
			configurable: true,
			writable: true,
		});
	}
	const run = (action: object) =>
		operatePage(
			{ tab: "tab", ...action } as never,
			"https://mail.example",
			1,
			isSecretField,
			{ phase: "act", closedFields: false },
		) as string;
	return {
		document,
		run,
		read: (from: { textFrom?: number; controlsFrom?: number } = {}) => {
			const answer = run({ action: "snapshot", ...from });
			expect(answer.length).toBeLessThanOrEqual(19_500);
			return JSON.parse(answer) as {
				incomplete?: string;
				text?: string;
				controls?: { target: string; label: string }[];
			};
		},
		has: (target: string) =>
			run({ action: "scroll", target, y: 1 }) !== "Take a fresh snapshot",
	};
}
const next = (part: { incomplete?: string }, name: string) =>
	Number(part.incomplete?.match(new RegExp(`with ${name} ([1-9]\\d*)`))?.[1]) ||
	undefined;

test("a Post button fires once and names the action for chat", () => {
	const page = inbox(1);
	const post = page.document.querySelector("button")!;
	post.textContent = "Post";
	let clicks = 0;
	post.addEventListener("click", () => clicks++);
	const target = page.read().controls![0]!.target;
	expect(page.run({ action: "click", target })).toBe("Clicked “Post”");
	expect(page.run({ action: "click", target })).toBe("Take a fresh snapshot");
	expect(clicks).toBe(1);
});

test("one-time code and card fields require handoff", () => {
	const page = inbox(0);
	page.document.body.innerHTML =
		'<input data-at="0" placeholder="Verification code" autocomplete="one-time-code">' +
		'<input data-at="1" placeholder="Card number" autocomplete="cc-number">';
	const controls = page.read().controls ?? [];
	expect(controls).toHaveLength(2);
	for (const field of controls) {
		expect(page.run({ action: "click", target: field.target })).toBe(
			"Request human control for this field",
		);
	}
});

test("a short page is whole and says nothing is missing", () => {
	const part = inbox(5).read();
	expect(part.incomplete).toBeUndefined();
	expect(part.controls).toHaveLength(5);
});

test("a long inbox says it is incomplete and can be read to its end", () => {
	const page = inbox(400);
	const first = page.read();
	expect(first.incomplete).toStartWith("This is only part of the page.");
	expect(first.text).not.toContain("Message 399 ");

	let text = first.text!;
	for (let from = next(first, "textFrom"); from;) {
		const part = page.read({ textFrom: from });
		expect(part.controls).toBeUndefined();
		text += part.text;
		from = next(part, "textFrom");
	}
	const labels = first.controls!.map(({ label }) => label);
	for (let from = next(first, "controlsFrom"); from;) {
		const part = page.read({ controlsFrom: from });
		labels.push(...part.controls!.map(({ label }) => label));
		from = next(part, "controlsFrom");
	}
	for (let at = 0; at < 400; at++) expect(text).toContain(`Message ${at} `);
	expect(labels).toEqual(Array.from({ length: 400 }, (_, at) => `Open ${at}`));
	// What the first part named can still be used.
	expect(page.has(first.controls![0]!.target)).toBe(true);
});

test("a scrolled page starts at what is on screen and names what is above", () => {
	const page = inbox(400, 200 * LINE);
	page.document.body.insertAdjacentHTML(
		"afterbegin",
		'<header data-at="200" style="position:sticky;top:0"><span>Inbox</span></header>',
	);
	const first = page.read();
	expect(first.text).toStartWith("Message 200 ");
	expect(first.incomplete).toContain("above it with textFrom 0");
	expect(page.read({ textFrom: 0 }).text).toStartWith("Inbox\nMessage 0 ");
});

test("reading on leaves out a control that became a password field", () => {
	const page = inbox(160);
	const from = next(page.read(), "controlsFrom")!;
	const field = page.document.createElement("input");
	field.type = "password";
	page.document.querySelectorAll("button")[from]!.replaceWith(field);
	const { controls } = page.read({ controlsFrom: from });
	expect(controls!.map(({ label }) => label)).not.toContain(`Open ${from}`);
	expect(controls).toHaveLength(160 - from - 1);
});
