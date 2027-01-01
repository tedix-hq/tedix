import { ui } from "tedix:ui";

const { settings } = await tedix.call("context");
// The viewer's own language where the settings carry it, else `copy`.
const language = tedix.format.locale?.()?.split("-")[0];
const copy = settings.translations?.[language] ?? settings.copy;
const el = ui.el;
const call = (method, input) =>
	tedix.call("app.call", { method, args: input ? [input] : [] });
const fill = (template, values) =>
	template.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const say = (key) => copy.errors[key] ?? copy.errors.failed;
const date = (value) =>
	tedix.format.date(value, { dateStyle: "medium", timeStyle: "short" });
const people = await tedix.call("members.activePeople").catch(() => []);

const status = ui.status("");
const form = el("div", {});
const lists = el("div", { class: "tv-lists" });
let person = false;
let timer;

function button(label, onClick, attrs = {}) {
	return el("button", {
		class: "tx-button",
		text: label,
		attrs: { type: "button", ...attrs },
		on: {
			click: async (event) => {
				const target = event.currentTarget;
				target.disabled = true;
				try {
					await onClick();
				} catch {
					status.textContent = copy.errors.failed;
				} finally {
					target.disabled = false;
				}
			},
		},
	});
}

/** Runs one change, then shows what the app saved. */
async function change(method, input) {
	status.textContent = "";
	const result = await call(method, input);
	if (result?.error) status.textContent = say(result.error);
	await refresh();
	return !result?.error;
}

function field(label, attrs) {
	const control = el("input", { attrs });
	return {
		control,
		node: el(
			"label",
			{ class: "tv-field" },
			el("span", { text: label }),
			control,
		),
	};
}

function check(label, attrs) {
	const control = el("input", { attrs });
	return {
		control,
		node: el(
			"label",
			{ class: "tv-check" },
			control,
			el("span", { text: label }),
		),
	};
}

function localTime(value) {
	return new Date(value.getTime() - value.getTimezoneOffset() * 60_000)
		.toISOString()
		.slice(0, 16);
}

function showForm(draft) {
	const question = field(copy.question, {
		type: "text",
		maxlength: 300,
		value: draft?.question ?? "",
	});
	const options = el("div", { class: "tv-stack" });
	const inputs = () => [...options.querySelectorAll("input")];
	const add = button(copy.addOption, () => addOption(""));
	function number() {
		[...options.children].forEach((row, index) => {
			const label = fill(copy.option, { n: index + 1 });
			row.querySelector("span").textContent = label;
			const remove = row.querySelector("button");
			remove.setAttribute(
				"aria-label",
				fill(copy.removeOption, { n: index + 1 }),
			);
			remove.hidden = options.children.length <= 2;
		});
		add.hidden = options.children.length >= 6;
	}
	function addOption(value) {
		const option = field(copy.option, { type: "text", maxlength: 120, value });
		const row = el("div", { class: "tv-option" }, option.node);
		row.append(
			button("×", () => {
				row.remove();
				number();
			}),
		);
		options.append(row);
		number();
	}
	for (const value of draft?.options ?? ["", ""]) addOption(value);
	const voters = people.map(({ value, label, signInId }) => {
		const box = check(label, { type: "checkbox", value });
		return { ...box, id: signInId ?? value, name: label };
	});
	const closes = field(copy.closes, {
		type: "datetime-local",
		value: localTime(new Date(Date.now() + 24 * 60 * 60 * 1000)),
	});
	const names = [true, false].map((shown) =>
		check(shown ? copy.show : copy.hide, { type: "radio", name: "names" }),
	);
	names[draft && !draft.showNames ? 1 : 0].control.checked = true;
	const warning = el("p", { attrs: { role: "status" } });
	const warn = () => {
		const count = voters.filter(({ control }) => control.checked).length;
		warning.textContent =
			names[1].control.checked && count > 0 && count < 3 ? copy.fewVoters : "";
	};
	const submit = el("button", {
		class: "tx-button tx-primary",
		text: copy.start,
		attrs: { type: "submit" },
	});
	const node = el(
		"form",
		{ class: "tx-card tv-stack" },
		question.node,
		options,
		add,
		el(
			"fieldset",
			{},
			el("legend", { text: copy.voters }),
			...voters.map((voter) => voter.node),
			el("p", { class: "tv-muted", text: copy.voterHelp }),
		),
		closes.node,
		el(
			"fieldset",
			{},
			el("legend", { text: copy.namesLegend }),
			...names.map((choice) => choice.node),
			el("p", { class: "tv-muted", text: copy.hideHelp }),
		),
		el("p", { class: "tv-muted", text: copy.fixed }),
		warning,
		el(
			"div",
			{ class: "tv-actions" },
			submit,
			button(copy.cancel, () => form.replaceChildren()),
		),
	);
	node.addEventListener("change", warn);
	warn();
	node.addEventListener("submit", async (event) => {
		event.preventDefault();
		submit.disabled = true;
		const closing = new Date(closes.control.value);
		try {
			const started = await change("start", {
				...(draft && { id: draft.id }),
				question: question.control.value,
				options: inputs().map((input) => input.value),
				voters: voters
					.filter(({ control }) => control.checked)
					.map(({ id, name }) => ({ id, name })),
				closesAt: Number.isNaN(closing.getTime()) ? "" : closing.toISOString(),
				showNames: names[0].control.checked,
			});
			if (started) form.replaceChildren();
		} catch {
			status.textContent = copy.errors.failed;
		} finally {
			submit.disabled = false;
		}
	});
	form.replaceChildren(node);
	question.control.focus();
}

const votesText = (n) => (n === 1 ? copy.oneVote : fill(copy.votes, { n }));

function outcome(vote) {
	const most = Math.max(...vote.counts);
	if (!most) return copy.noVotes;
	const winners = vote.options.filter(
		(_, index) => vote.counts[index] === most,
	);
	return winners.length === 1
		? fill(copy.decided, { choice: winners[0] })
		: fill(copy.tie, { choices: winners.join(", ") });
}

/** The numbers, and the names when the vote shows them. */
function tally(vote) {
	return el(
		"ul",
		{ class: "tv-tally" },
		...vote.options.map((option, index) =>
			el(
				"li",
				{},
				el("span", { text: option, attrs: { translate: "no" } }),
				el("strong", { text: votesText(vote.counts[index]) }),
				vote.names?.[index].length
					? el("span", {
							class: "tv-muted",
							text: vote.names[index].join(", "),
							attrs: { translate: "no" },
						})
					: null,
			),
		),
	);
}

function card(vote, ...body) {
	return el(
		"article",
		{ class: "tx-card tv-stack" },
		el("h3", { text: vote.question, attrs: { translate: "no" } }),
		...body,
	);
}

function facts(vote, ...more) {
	return el("p", {
		class: "tv-muted",
		text: [
			...more,
			vote.showNames ? copy.shown : copy.hidden,
			vote.askedBy && fill(copy.askedBy, { name: vote.askedBy }),
		]
			.filter(Boolean)
			.join(" · "),
	});
}

const turnout = (vote) =>
	fill(copy.turnout, { voted: vote.voted, total: vote.voters.length });

function openCard(vote) {
	const choices = vote.canVote
		? el(
				"div",
				{
					class: "tv-stack",
					attrs: { role: "group", "aria-label": vote.question },
				},
				...vote.options.map((option, index) =>
					button(option, () => change("vote", { id: vote.id, choice: index }), {
						"aria-pressed": String(vote.yourChoice === index),
						translate: "no",
					}),
				),
			)
		: null;
	return card(
		vote,
		facts(
			vote,
			fill(copy.closesAt, { date: date(vote.closesAt) }),
			turnout(vote),
		),
		choices,
		el("p", {
			text: !vote.canVote
				? copy.notVoter
				: vote.yourChoice === null
					? copy.pick
					: fill(copy.yourVote, { choice: vote.options[vote.yourChoice] }),
		}),
		vote.counts ? tally(vote) : null,
		el("p", {
			class: "tv-muted",
			text: fill(copy.eligible, {
				names: vote.voters.map(({ name }) => name).join(", "),
			}),
		}),
		vote.canClose
			? button(copy.closeNow, () => change("close", { id: vote.id }))
			: null,
	);
}

function section(title, cards, empty) {
	return el(
		"section",
		{ class: "tv-stack", attrs: { "aria-label": title } },
		el("h2", { text: title }),
		...(cards.length ? cards : [el("p", { class: "tv-muted", text: empty })]),
	);
}

async function refresh() {
	const result = await call("list");
	if (result.error) {
		lists.replaceChildren(el("p", { text: say(result.error) }));
		return;
	}
	person = result.person;
	ask.hidden = !person;
	const of = (state) => result.votes.filter((vote) => vote.status === state);
	const drafts = of("draft").map((vote) =>
		card(
			vote,
			el("p", { text: vote.options.join(" · "), attrs: { translate: "no" } }),
			facts(vote),
			person
				? el(
						"div",
						{ class: "tv-actions" },
						button(copy.review, () => showForm(vote)),
						button(copy.discard, () => change("discard", { id: vote.id })),
					)
				: null,
		),
	);
	const open = of("open");
	lists.replaceChildren(
		...(drafts.length ? [section(copy.drafts, drafts)] : []),
		section(copy.open, open.map(openCard), copy.none),
		section(
			copy.decisions,
			of("closed")
				.sort((a, b) => b.closedAt.localeCompare(a.closedAt))
				.map((vote) =>
					card(
						vote,
						el("p", {}, el("strong", { text: outcome(vote) })),
						tally(vote),
						!vote.showNames && vote.voted < 3
							? el("p", { text: copy.fewBallots })
							: null,
						facts(
							vote,
							fill(copy.closedAt, { date: date(vote.closedAt) }),
							turnout(vote),
						),
					),
				),
			copy.noDecisions,
		),
	);
	// Show the decision when the next deadline passes while the app is open.
	clearTimeout(timer);
	const next = Math.min(...open.map((vote) => Date.parse(vote.closesAt)));
	if (next - Date.now() < 2 ** 31)
		timer = setTimeout(
			() => void refresh(),
			Math.max(next - Date.now(), 0) + 1000,
		);
}

const ask = button(copy.ask, () => showForm());
ask.classList.add("tx-primary");
ask.hidden = true;

document.getElementById("app").append(
	el("style", {
		text: `
		.team-vote { display: grid; gap: 1rem; max-width: 44rem; margin: auto;
			padding: 1rem; min-width: 0; overflow-wrap: anywhere; }
		.team-vote :is(h1, h2, h3, p, ul) { margin: 0; }
		.team-vote [hidden] { display: none !important; }
		.team-vote :is(.tv-stack, .tv-lists, fieldset, .tv-field) { display: grid; gap: .6rem; min-width: 0; }
		.team-vote .tv-lists { gap: 1.25rem; }
		.team-vote .tv-field { gap: .3rem; }
		.team-vote fieldset { border: 0; margin: 0; padding: 0; }
		.team-vote :is(input[type="text"], input[type="datetime-local"]) { box-sizing: border-box;
			width: 100%; min-width: 0; min-height: 44px; padding: .6rem; font: inherit; color: inherit;
			background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, ButtonBorder);
			border-radius: var(--tedix-radius, .4rem); }
		.team-vote .tv-option { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .5rem; align-items: end; }
		.team-vote .tv-check { display: flex; gap: .5rem; align-items: center; min-height: 44px; }
		.team-vote button { min-height: 44px; min-width: 44px; max-width: 100%; white-space: normal; }
		.team-vote button[aria-pressed="true"] { outline: 2px solid var(--tedix-primary, AccentColor); font-weight: 600; }
		.team-vote button[aria-pressed="true"]::before { content: "✓ "; }
		.team-vote .tv-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
		.team-vote .tv-tally { list-style: none; padding: 0; display: grid; gap: .4rem; }
		.team-vote .tv-tally li { display: flex; flex-wrap: wrap; gap: .25rem .75rem; }
		.team-vote .tv-muted { color: var(--tedix-muted-fg, GrayText); }
		.team-vote [role="status"]:empty { display: none; }
		.team-vote :focus-visible { outline: 2px solid var(--tedix-primary, AccentColor); outline-offset: 2px; }
	`,
	}),
	el(
		"main",
		{ class: "team-vote" },
		el("h1", { text: copy.title }),
		el("p", { text: copy.intro }),
		el("div", { class: "tv-actions" }, ask),
		form,
		status,
		lists,
	),
);

lists.textContent = copy.loading;
tedix.onStateChange(() => void refresh());
await refresh();
