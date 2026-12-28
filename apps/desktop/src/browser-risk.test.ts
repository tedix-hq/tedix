import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { findRisk, saysRisk } from "./browser-risk";

/** Whether a step on the first element of this page asks the person. */
function asks(
	html: string,
	step: Parameters<typeof findRisk>[1] = { how: "press" },
	declared = false,
) {
	const window = new Window();
	const { document, HTMLElement, HTMLInputElement, HTMLFormElement } = window;
	Object.assign(globalThis, {
		document,
		HTMLElement,
		HTMLInputElement,
		HTMLFormElement,
	});
	document.body.innerHTML = html;
	const node = document.querySelector("[data-step]") as unknown as Element;
	return findRisk(node, step, saysRisk, declared) !== null;
}

test("asks before a control that may send, buy, delete or give access", () => {
	const enter = { how: "key", key: "Enter" } as const;
	for (const [html, step] of [
		["<button data-step>Post</button>"],
		["<button><span data-step>Buy now</span></button>"],
		['<div role="button" aria-label="Delete" data-step></div>'],
		["<button data-step><svg></svg></button>"],
		["<form><input><button data-step>Next</button></form>"],
		[
			'<div role="dialog">Delete this post? <button type="button" data-step>OK</button></div>',
		],
		['<a href="/x" data-step>Delete post</a>'],
		["<form><input data-step><button>Next</button></form>", enter],
		["<textarea data-step></textarea>", enter],
		[
			'<div><div data-step>Here</div><i aria-label="Trash"></i></div>',
			{ how: "drop", text: "Card" },
		],
		[
			'<select aria-label="Role" data-step></select>',
			{ how: "choose", option: "Admin" },
		],
	] as [string, Parameters<typeof findRisk>[1]?][])
		expect([html, asks(html, step)]).toEqual([html, true]);
	for (const [html, step] of [
		['<button type="button" data-step>Next</button>'],
		['<a href="/x" data-step>How to delete a post from your page</a>'],
		["<form><input type=search><button data-step>Search</button></form>"],
		["<form><input type=search data-step></form>", enter],
		[
			'<select aria-label="Size" data-step></select>',
			{ how: "choose", option: "Large" },
		],
	] as [string, Parameters<typeof findRisk>[1]?][])
		expect([html, asks(html, step)]).toEqual([html, false]);
});

test("a tedi can add a question", () => {
	const html = '<button type="button" data-step>Next</button>';
	expect(asks(html, { how: "press" }, true)).toBe(true);
});

test("finds sending, buying, deleting and allowing in each language Tedix offers", () => {
	for (const text of [
		"Post",
		"Buy now",
		"DELETE",
		"Authorize app",
		"Jetzt kaufen",
		"Zahlungspflichtig bestellen",
		"Beitrag löschen",
		// The same letter as two characters.
		"Beitrag lo\u0308schen",
		"Zugriff erlauben",
		"Enviar mensaje",
		"Eliminar",
		"Finalizar compra",
		"S’abonner",
		"Passer commande",
		"Autoriser",
		"Usuń",
		"Zapłać",
		"Udostępnij",
		"Excluir",
		"Compartilhar",
	])
		expect([text, saysRisk(text)]).toEqual([text, true]);
	for (const text of [
		"Next",
		"Close",
		"Cancel",
		"Search",
		"Postcode",
		"Facebook",
		"Bookmarks",
		"Payload",
		"Weiter",
		"Abbrechen",
		"Suivant",
		"Dalej",
	])
		expect([text, saysRisk(text)]).toEqual([text, false]);
});
