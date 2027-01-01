import { ui } from "tedix:ui";

const root = document.getElementById("app");
const { settings, role } = await tedix.call("context");
const { copy } = settings;
const call = (method, ...args) => tedix.call("app.call", { method, args });
const { el, button, card } = ui;

const style = el("style", {
	text: `
	body { margin: 0; }
	main { box-sizing: border-box; margin: auto; max-width: 54rem; padding: 16px; display: grid; gap: 12px; }
	.programme-versions { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); }
	.programme-versions p, .programme-message { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
	.programme-contacts { display: grid; gap: 4px; padding: 0; border: 0; min-width: 0; margin: 0 0 12px; }
	.programme-contacts label { display: flex; gap: 8px; align-items: center; min-height: 44px; overflow-wrap: anywhere; }
	.programme-contacts label span { min-width: 0; }
	main button { min-height: 44px; }
`,
});
document.head.append(style);

const main = el("main", {}, el("h1", { text: copy.title }));
const status = ui.status("");
const content = el("div");
main.append(status, content);
root.append(main);

function paragraph(text) {
	return el("p", { text });
}

let version = 0;
async function load(message = "") {
	const generation = ++version;
	status.textContent = message || copy.loading;
	content.replaceChildren();
	try {
		const review = await call("review");
		if (generation !== version) return;
		status.textContent = message;
		if (review.status !== "review") {
			content.append(
				paragraph(copy.unchanged),
				button(copy.reload, () => load()),
			);
			return;
		}
		showReview(review);
	} catch {
		if (generation !== version) return;
		status.textContent = "";
		content.append(
			ui.alert(copy.unavailable),
			button(copy.reload, () => load()),
		);
	}
}

function showReview(data) {
	const selected = new Set();
	const options = el(
		"fieldset",
		{ class: "programme-contacts" },
		el("legend", { text: copy.recipients }),
	);
	const send = button(
		copy.send,
		async () => {
			lock(true);
			status.textContent = copy.sending;
			try {
				const result = await call("send", {
					review: data.review,
					emails: [...selected],
				});
				await load(copy[result.status] ?? copy.results);
			} catch {
				await load(copy.sendUnknown);
			}
		},
		{ variant: "primary", disabled: true },
	);

	function lock(busy) {
		options.disabled = busy;
		send.disabled = busy || selected.size === 0 || selected.size > 50;
		reload.disabled = busy;
	}

	for (const { email, name, role, delivery } of data.contacts) {
		const input = el("input", {
			attrs: { type: "checkbox", disabled: Boolean(delivery) },
			on: {
				change: () => {
					if (input.checked) selected.add(email);
					else selected.delete(email);
					lock(false);
				},
			},
		});
		const identity = name === email ? name : `${name} (${email})`;
		options.append(
			el(
				"label",
				{},
				input,
				el("span", {
					text: `${identity} · ${copy[role]}${delivery ? ` · ${copy[delivery]}` : ""}`,
				}),
			),
		);
	}
	if (!data.contacts.length) options.append(paragraph(copy.noContacts));
	const reload = button(copy.reload, () => load(), { variant: "quiet" });
	const open = button(
		copy.open,
		async () => {
			try {
				await tedix.call("app.openLink", { url: data.url });
			} catch {
				status.textContent = copy.openFailed;
			}
		},
		{ variant: "quiet" },
	);
	const before = el("p", { text: data.before ?? copy.noPrevious });
	const after = el("p", { text: data.after });
	content.replaceChildren(
		paragraph(copy.description),
		el(
			"div",
			{ class: "programme-versions" },
			card({ title: copy.previous }, before),
			card({ title: copy.latest }, after),
		),
		open,
		card(
			{ title: copy.notice },
			el("strong", { text: data.subject }),
			el("p", { class: "programme-message", text: data.text }),
		),
		paragraph(copy.selectionHelp),
		options,
		el("div", { class: "tx-row" }, send, reload),
	);
}

if (role === "owner" || role === "build") await load();
else status.textContent = copy.access;
await tedix.call("app.ready", {});
