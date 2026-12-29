/**
 * The window that brings sign-ins over: browser and profile, then sites with
 * nothing ticked, then what came over. Site and profile names come from
 * another program's files, so they are only ever set as text.
 */
import type {
	BroughtSite,
	BrowserChoice,
	Choice,
	Failure,
	Missed,
	SiteRow,
} from "./sign-in-import";
import type { SignInApi } from "./sign-in-preload";
import { computer } from "./computer";
import { button, el, onButtonsChange } from "./ui-dom";

declare const tedixSignIns: SignInApi;

type View =
	| { step: "loading" }
	| { step: "browser" }
	| { step: "sites"; sites: SiteRow[] }
	| { step: "failed"; failure: Failure; retry: () => unknown }
	| { step: "result"; sites: BroughtSite[] }
	| { step: "removed"; count: number }
	| { step: "broke" };

const main = document.getElementById("main")!;
const footer = document.getElementById("footer")!;
let browsers: BrowserChoice[] = [];
let imported: string[] = [];
let choice: Choice | undefined;
let view: View = { step: "loading" };
const picked = new Set<string>();
let search = "";

const browser = () => browsers.find((one) => one.id === choice?.source);
const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? "" : "s"}`;

function show(next: View) {
	view = next;
	draw();
}

async function load() {
	const found = await tedixSignIns.browsers();
	browsers = found.browsers;
	imported = found.imported;
	if (!browser()) {
		const first = browsers[0];
		choice = first && {
			source: first.id,
			profile: first.profiles[0]!.directory,
		};
	}
	show({ step: "browser" });
}

async function listSites() {
	picked.clear();
	search = "";
	show({ step: "loading" });
	const listed = await tedixSignIns.sites(choice!);
	show(
		"failure" in listed
			? { step: "failed", failure: listed.failure, retry: listSites }
			: { step: "sites", sites: listed.sites },
	);
}

async function bring(sites: SiteRow[]) {
	const done = await tedixSignIns.bring(choice!, [...picked]).catch(() => null);
	if (!done) return show({ step: "broke" });
	if ("failure" in done)
		return show({
			step: "failed",
			failure: done.failure,
			retry: () => show({ step: "sites", sites }),
		});
	imported = (await tedixSignIns.browsers()).imported;
	show({ step: "result", sites: done.sites });
}

async function remove() {
	const count = await tedixSignIns.remove().catch(() => null);
	if (count === null) return show({ step: "broke" });
	imported = [];
	show({ step: "removed", count });
}

const removeButton = () =>
	button("Remove imported sign-ins", "plain", remove, false, {
		pending: "Removing…",
		key: "remove",
	});

function browserStep(): [Node[], Node[]] {
	if (!browsers.length)
		return [
			[
				el("h1", "", "Bring your sign-ins"),
				el(
					"p",
					"",
					`No other browser on this ${computer} has sign-ins to bring.`,
				),
			],
			[button("Check again", "primary", load)],
		];
	const rows = browsers.map((one) => {
		const radio = Object.assign(el("input"), {
			type: "radio",
			name: "browser",
			checked: one.id === choice?.source,
		});
		radio.onchange = () => {
			choice = { source: one.id, profile: one.profiles[0]!.directory };
			draw();
		};
		let profiles: HTMLSelectElement | undefined;
		if (one.id === choice?.source && one.profiles.length > 1) {
			profiles = el("select");
			profiles.ariaLabel = `${one.name} profile`;
			for (const profile of one.profiles)
				profiles.append(
					Object.assign(el("option", "", profile.name), {
						value: profile.directory,
					}),
				);
			profiles.value = choice.profile;
			profiles.onchange = () => {
				choice = { source: one.id, profile: profiles!.value };
			};
		}
		return el("label", "", radio, el("span", "", one.name), profiles);
	});
	return [
		[
			el("h1", "", "Bring your sign-ins"),
			el(
				"p",
				"",
				`Sites you are signed in to elsewhere open signed in, in Default tabs. Cookies only, never saved passwords. They stay on this ${computer}.`,
			),
			el("div", "rows", ...rows),
			imported.length
				? el(
						"p",
						"note",
						`Brought earlier: ${imported.join(", ")}. Removing signs you out of ${imported.length === 1 ? "it" : "them"} in Default tabs.`,
					)
				: "",
		].filter(Boolean) as Node[],
		[
			...(imported.length ? [removeButton()] : []),
			button("Show sites", "primary", listSites),
		],
	];
}

function sitesStep(sites: SiteRow[]): [Node[], Node[]] {
	const name = browser()!.name;
	const matching = sites.filter((row) => row.site.includes(search));
	const ordinary = matching.filter((row) => !row.sensitive);
	const careful = matching.filter((row) => row.sensitive);
	const list = (rows: SiteRow[]) =>
		el(
			"div",
			"rows",
			...rows.map((row) => {
				const box = Object.assign(el("input"), {
					type: "checkbox",
					checked: picked.has(row.site),
					value: row.site,
				});
				box.dataset.key = `site ${row.site}`;
				box.onchange = () => {
					if (box.checked) picked.add(row.site);
					else picked.delete(row.site);
					drawFooter();
				};
				return el(
					"label",
					"",
					box,
					el("span", "", row.site),
					el("small", "", plural(row.cookies, "cookie")),
				);
			}),
		);
	const field = Object.assign(el("input"), {
		type: "search",
		placeholder: "Search sites",
		ariaLabel: "Search sites",
		value: search,
	});
	field.oninput = () => {
		search = field.value.trim().toLowerCase();
		draw();
		const next = main.querySelector<HTMLInputElement>("input[type=search]")!;
		next.focus();
		next.setSelectionRange(next.value.length, next.value.length);
	};
	const body: Node[] = [
		el("h1", "", `Choose sites from ${name}`),
		field,
		ordinary.length
			? list(ordinary)
			: el(
					"p",
					"note",
					sites.length ? "No matching sites." : "No sign-ins here.",
				),
	];
	if (ordinary.length > 1)
		body.push(
			button("Select all of these", "quiet", () => {
				for (const row of ordinary) picked.add(row.site);
				draw();
			}),
		);
	if (careful.length)
		body.push(
			el("h2", "", "Banks, mail and password managers"),
			el(
				"p",
				"note",
				"Off unless you tick them. Tedix recognises common ones, so check the list above too.",
			),
			list(careful),
		);
	return [body, sitesFooter(sites)];
}

function sitesFooter(sites: SiteRow[]): Node[] {
	const from = browser()!;
	return [
		el(
			"p",
			"note",
			`${from.keychain ? `Next, ${computer === "Mac" ? "macOS" : "your computer"} asks for your login password so Tedix can read “${from.name} Safe Storage” in your Keychain. Choose Allow. It can ask twice. ` : ""}Signing out of a site in Tedix can sign you out in ${from.name} too.`,
		),
		button("Back", "plain", () => show({ step: "browser" })),
		button(
			picked.size ? `Bring ${plural(picked.size, "site")}` : "Bring sites",
			"primary",
			() => bring(sites),
			!picked.size,
			{ pending: "Bringing…", key: "bring" },
		),
	];
}

/** Ticking a box must not redraw the list under the pointer. */
function drawFooter() {
	if (view.step === "sites") footer.replaceChildren(...sitesFooter(view.sites));
}

function failedStep(failure: Failure, retry: () => unknown): [Node[], Node[]] {
	const name = browser()?.name ?? "the browser";
	const words: Record<Failure, [string, string]> = {
		"disk-access": [
			"Tedix needs Full Disk Access",
			`macOS keeps Safari’s sign-ins from other apps. Turn on Tedix under Full Disk Access, reopen Tedix if macOS asks, then check again. It lets Tedix read your files, so you can turn it off afterwards.`,
		],
		"keychain-denied": [
			`Tedix did not get ${name}’s key`,
			"Nothing was brought over. Try again and choose Allow when macOS asks.",
		],
		"keychain-missing": [
			`${name} has no key in your Keychain`,
			`Open ${name} once, sign in to a site, then try again.`,
		],
		"keychain-unavailable": [
			"Tedix could not open your Keychain",
			"This is a fault in this version of Tedix. Nothing was brought over. Check for a Tedix update, or bring sign-ins from Safari or Firefox.",
		],
		unreadable: [
			`Tedix could not read ${name}’s sign-ins`,
			`Quit ${name} and try again.`,
		],
	};
	const [title, detail] = words[failure];
	return [
		[el("h1", "", title), el("p", "", detail)],
		[
			button("Back", "plain", () => show({ step: "browser" })),
			...(failure === "disk-access"
				? [
						button("Open System Settings", "plain", () =>
							tedixSignIns.diskAccess(),
						),
					]
				: []),
			button("Try again", "primary", retry),
		],
	];
}

const WHY: Record<Missed, string> = {
	expired: "already expired",
	apart: "kept apart by the other browser",
	unreadable: "could not be decrypted",
	refused: "not accepted",
};

function resultStep(sites: BroughtSite[]): [Node[], Node[]] {
	const came = sites.filter((one) => one.brought);
	const ending = came.filter((one) => one.ending).length;
	const rows = sites.map((one) => {
		const missed = Object.entries(one.missed)
			.map(([why, count]) => `${count} ${WHY[why as Missed]}`)
			.join(", ");
		return el(
			"div",
			"",
			el("span", "", one.site),
			el(
				"small",
				"",
				[
					one.brought
						? `${plural(one.brought, "cookie")} brought`
						: "Not brought",
					missed && `left out: ${missed}`,
				]
					.filter(Boolean)
					.join("; "),
			),
		);
	});
	return [
		[
			el(
				"h1",
				"",
				came.length
					? `Brought sign-ins for ${plural(came.length, "site")}`
					: "Nothing was brought over",
			),
			el(
				"p",
				"",
				came.length
					? `Open ${came.length === 1 ? "it" : "them"} in a Default tab. Reload a tab that is already open.`
					: "Sign in to these sites directly in a Default tab.",
			),
			el("div", "rows", ...rows),
			ending
				? el(
						"p",
						"note",
						`${plural(ending, "site")} use${ending === 1 ? "s" : ""} cookies that end when you quit Tedix. If one asks you to sign in again then, bring it over again.`,
					)
				: "",
		].filter(Boolean) as Node[],
		[
			...(imported.length ? [removeButton()] : []),
			button("Done", "primary", () => tedixSignIns.close()),
		],
	];
}

function draw() {
	let parts: [Node[], Node[]];
	switch (view.step) {
		case "loading":
			parts = [[el("p", "note", "Looking…")], []];
			break;
		case "browser":
			parts = browserStep();
			break;
		case "sites":
			parts = sitesStep(view.sites);
			break;
		case "failed":
			parts = failedStep(view.failure, view.retry);
			break;
		case "result":
			parts = resultStep(view.sites);
			break;
		case "broke":
			parts = [
				[
					el("h1", "", "That did not finish"),
					el(
						"p",
						"",
						"Some sign-ins may have changed. Start again to bring or remove them.",
					),
				],
				[button("Start again", "primary", load)],
			];
			break;
		case "removed":
			parts = [
				[
					el("h1", "", "Removed"),
					el(
						"p",
						"",
						`Default tabs are signed out of ${plural(view.count, "site")} you had brought over.`,
					),
				],
				[button("Done", "primary", () => tedixSignIns.close())],
			];
	}
	main.replaceChildren(...parts[0]);
	footer.replaceChildren(...parts[1]);
}

onButtonsChange(() => (view.step === "sites" ? drawFooter() : draw()));
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") void tedixSignIns.close();
});
draw();
void load();
