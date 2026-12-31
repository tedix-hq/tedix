import { ui } from "tedix:ui";

const root = document.getElementById("app");
const { role, settings, shareInput } = await tedix.call("context");
const copy = settings.copy;
const call = (method, ...args) => tedix.call("app.call", { method, args });
const organizer = role === "owner" || role === "build";
const demo = Boolean(settings.shareUrl);
const notice = ui.el("p", { class: "notice", attrs: { role: "status" } });
const body = ui.el("main", { class: "collection" });
const style = ui.el("style", {
	text: `
		.collection { max-inline-size: 52rem; margin: auto; padding: clamp(1rem, 4vw, 2rem); overflow-wrap: anywhere; }
		.collection h1 { font-size: 1.65rem; margin: 0 0 .5rem; }
		.collection h2 { font-size: 1.15rem; margin-block: 1.35rem .5rem; }
		.collection p { margin-block: .5rem 1rem; }
		.collection button, .collection input, .collection textarea { min-height: 44px; }
		.collection :focus-visible { outline: 2px solid var(--tedix-primary, AccentColor); outline-offset: 2px; }
		.collection form, .collection label { display: grid; gap: .5rem; }
		.collection form { gap: 1rem; margin-block: 1rem; }
		.collection input, .collection textarea { box-sizing: border-box; inline-size: 100%; font: inherit; padding: .6rem; color: inherit;
			background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, ButtonBorder); border-radius: var(--tedix-radius, .4rem); }
		.collection ul { list-style: none; margin: 0; padding: 0; }
		.collection li { padding-block: .55rem; border-block-end: 1px solid var(--tedix-border, ButtonBorder); }
		.collection .actions, .collection .recipient { display: flex; align-items: center; gap: .5rem 1rem; flex-wrap: wrap; }
		.collection .recipient strong { flex: 1 1 14rem; min-inline-size: 0; }
		.collection .notice { color: var(--tedix-muted-fg, CanvasText); }
		.collection .notice:empty { display: none; }
	`,
});
const content = ui.el("div", {});
body.append(
	ui.el("h1", { text: organizer ? copy.title : copy.formTitle }),
	notice,
	content,
);
root.append(style, body);

async function run(action, work, failure = copy.error) {
	action.disabled = true;
	notice.textContent = "";
	try {
		await work();
	} catch {
		notice.textContent = failure;
	} finally {
		action.disabled = false;
	}
}

function button(label, work, variant = "quiet") {
	const action = ui.button(label, () => void run(action, work), { variant });
	action.type = "button";
	return action;
}

function field(label, value, max, multiline = false) {
	const input = ui.el(multiline ? "textarea" : "input", {
		attrs: {
			required: true,
			maxlength: max,
			...(multiline ? { rows: 3 } : {}),
		},
	});
	input.value = value;
	return {
		input,
		element: ui.el("label", {}, ui.el("span", { text: label }), input),
	};
}

function form(fields, label, save) {
	const submit = ui.button(label, () => {}, { variant: "primary" });
	submit.type = "submit";
	return ui.el(
		"form",
		{
			on: {
				submit: (event) => {
					event.preventDefault();
					void run(submit, () => save(fields.map(({ input }) => input.value)));
				},
			},
		},
		...fields.map(({ element }) => element),
		submit,
	);
}

function setup(status) {
	const questions = settings.questions.map((question, index) =>
		field(
			`${copy.question} ${index + 1}`,
			status?.questions[index] ?? question,
			200,
		),
	);
	const emails = field(
		copy.emails,
		(
			status?.recipients.map(({ email }) => email) ??
			settings.sampleRecipients ??
			[]
		).join("\n"),
		13_000,
		true,
	);
	content.replaceChildren(
		ui.el("p", { text: copy.setup }),
		form([...questions, emails], copy.save, async (values) => {
			const addresses = values
				.pop()
				.split(/[\s,;]+/)
				.filter(Boolean);
			await renderStatus(
				await call("prepareCollection", {
					questions: values,
					recipients: addresses,
				}),
			);
		}),
	);
}

function openLink(url, newTab) {
	return tedix.call("app.openLink", { url, newTab });
}

function recipientRow(person, shareUrl) {
	const children = [
		ui.el("strong", { text: person.email, attrs: { translate: "no" } }),
		ui.tag(
			person.answered ? copy.answered : copy.outstanding,
			person.answered ? "success" : "warning",
		),
	];
	if (person.code && shareUrl) {
		const url = `${shareUrl}#appInput=${encodeURIComponent(person.code)}`;
		if (demo)
			children.push(
				ui.el("span", { text: `${copy.deliveries}: ${person.deliveries}` }),
				button(copy.openReply, () => openLink(url, true)),
			);
		else if (!person.answered) {
			const address = encodeURIComponent(person.email).replace("%40", "@");
			const subject = encodeURIComponent(copy.mailSubject);
			const message = encodeURIComponent(`${copy.mailBody}\n\n${url}`);
			children.push(
				button(copy.openEmail, () =>
					openLink(`mailto:${address}?subject=${subject}&body=${message}`),
				),
			);
		}
	}
	return ui.el("li", { class: "recipient" }, ...children);
}

async function renderStatus(status) {
	if (!status) return setup(status);
	const shareUrl = settings.shareUrl ?? (await tedix.call("app.replyLink"));
	const { recipients } = status;
	const answered = recipients.filter((person) => person.answered).length;
	const sent = recipients.some((person) => person.deliveries);
	const actions = ui.el(
		"div",
		{ class: "actions" },
		button(copy.refresh, async () => renderStatus(await call("status"))),
		button(copy.sheet, () =>
			tedix.call("outputs.open", { slot: settings.replySlot }),
		),
	);
	if (status.sheetPending)
		actions.append(
			button(copy.sync, async () => {
				await call("syncSheet");
				await renderStatus(await call("status"));
			}),
		);
	if (!sent) actions.append(button(copy.edit, () => setup(status)));
	const review = ui.el("div", {});
	if (shareUrl && (!sent || (demo && answered < recipients.length))) {
		const kind = sent ? "remind" : "invite";
		actions.prepend(
			button(
				sent ? copy.reviewReminders : copy.reviewInvites,
				async () => {
					const batch = await call("review", kind);
					review.replaceChildren(
						ui.confirm({
							label: sent ? copy.reviewReminders : copy.reviewInvites,
							question: `${demo ? copy.confirmDescription : copy.inviteDescription} ${batch.emails.join(", ")}`,
							confirmLabel: demo ? copy.confirm : copy.confirmLinks,
							cancelLabel: copy.cancel,
							onConfirm: (event) => {
								void run(event.currentTarget, async () => {
									const result = await call("confirm", batch.id);
									await renderStatus(await call("status"));
									notice.textContent = demo
										? `${copy.simulated}: ${result.count}`
										: copy.linksReady;
								});
							},
							onCancel: () => review.replaceChildren(),
						}),
					);
				},
				"primary",
			),
		);
	}
	content.replaceChildren(
		ui.el("p", {
			text: demo ? copy.demo : shareUrl ? copy.sendHelp : copy.shareHelp,
		}),
		ui.el("p", {
			text: `${copy.answered}: ${answered} · ${copy.outstanding}: ${recipients.length - answered}`,
		}),
		...(status.sheetPending ? [ui.el("p", { text: copy.sheetPending })] : []),
		actions,
		review,
		ui.el("h2", { text: copy.recipients }),
		ui.el(
			"ul",
			{},
			...recipients.map((person) => recipientRow(person, shareUrl)),
		),
	);
}

async function load() {
	notice.textContent = copy.loading;
	try {
		if (organizer) {
			await renderStatus(await call("status"));
		} else {
			const reply = await call("form", shareInput ?? "");
			if (reply.answers) {
				content.replaceChildren(
					ui.el("p", { text: copy.received }),
					ui.el(
						"dl",
						{},
						...reply.questions.flatMap((question, index) => [
							ui.el("dt", { text: question }),
							ui.el("dd", { text: reply.answers[index] }),
						]),
					),
				);
			} else {
				content.replaceChildren(
					ui.el("p", { text: copy.private }),
					form(
						reply.questions.map((question) => field(question, "", 1000, true)),
						copy.submit,
						async (answers) => {
							await call("submit", shareInput, answers);
							content.replaceChildren(ui.el("p", { text: copy.received }));
						},
					),
				);
			}
		}
		notice.textContent = "";
	} catch {
		notice.textContent = organizer ? copy.error : copy.invalid;
		if (organizer) content.replaceChildren(button(copy.refresh, load));
	}
}

void load();
