import { randomUUID } from "node:crypto";
import ipaddr from "ipaddr.js";

const controls = "https://controls.invalid/tab-question";
export const tabQuestionScreen = `<main id="tab-question" hidden>
<section class="screen" aria-labelledby="tab-question-title">
<h1 id="tab-question-title"></h1>
<p id="tab-question-site"></p>
<p id="tab-question-detail"></p>
<form id="tab-question-form" action="${controls}">
<input type="hidden" name="id">
<div id="tab-question-fields" hidden>
<label id="tab-question-user" hidden>User name <input autocomplete="off" maxlength="4096"></label>
<label><span id="tab-question-label"></span> <input id="tab-question-value" autocomplete="off" maxlength="4096"></label>
</div>
<div class="foot">
<button id="tab-question-accept" type="submit"></button>
<a class="action" id="tab-question-cancel"></a>
</div>
</form>
</section>
</main>`;

/** Only localhost names and actual loopback, private or link-local IP literals. */
export function localCertificateUrl(value: string) {
	const url = URL.parse(value);
	if (url?.protocol !== "https:") return false;
	if (/(^|\.)localhost\.?$/.test(url.hostname)) return true;
	const host = url.hostname.replace(/^\[|\]$/g, "");
	return (
		ipaddr.isValid(host) &&
		["loopback", "private", "uniqueLocal", "linkLocal"].includes(
			ipaddr.process(host).range(),
		)
	);
}

const certificateReasons = new Map([
	[
		"net::ERR_CERT_AUTHORITY_INVALID",
		"The certificate was issued by an authority this computer doesn’t trust.",
	],
	[
		"net::ERR_CERT_COMMON_NAME_INVALID",
		"The certificate doesn’t match this site’s address.",
	],
	[
		"net::ERR_CERT_DATE_INVALID",
		"The certificate has expired or isn’t valid yet.",
	],
]);
const acceptedCertificates = new WeakMap<Electron.Session, Set<string>>();

type Question = {
	title: string;
	site: string;
	detail?: string;
	accept?: string;
	cancel?: string;
	field?: "auth" | "prompt";
	initial?: string;
	answer: (accept: boolean, value: string, username: string) => void;
};

/** This view belongs to Tedix. Neither the guest nor its Tedi can answer it. */
export function tabQuestions(
	page: Electron.WebContents,
	chrome: Electron.WebContents,
	host: {
		update: (code: string) => void;
		changed: () => void;
		human: () => boolean;
		refused: (text: string) => void;
	},
) {
	let current: (Question & { id: string }) | undefined;
	let pending: (() => void) | undefined;
	let approved = false;
	const answer = (accept: boolean, value = "", username = "") => {
		const question = current;
		if (!question) return;
		current = undefined;
		host.update(`{
			const screen = document.querySelector("#tab-question");
			delete screen.dataset.id;
			screen.hidden = true;
			document.querySelector("#tab-question-form").reset();
		}`);
		host.changed();
		question.answer(accept, value, username);
	};
	const show = (question: Question) => {
		if (current) return question.answer(false, "", "");
		const id = randomUUID();
		current = { ...question, id };
		host.update(`{
			const find = (part = "") => document.querySelector("#tab-question" + part);
			find().dataset.id = "${id}";
			find().hidden = false;
			find("-title").textContent = ${JSON.stringify(question.title)};
			find("-site").textContent = ${JSON.stringify(question.site)};
			find("-detail").textContent = ${JSON.stringify(question.detail ?? "")};
			find("-fields").hidden = ${!question.field};
			find("-user").hidden = ${question.field !== "auth"};
			find("-user input").value = "";
			find("-value").type = "${question.field === "auth" ? "password" : "text"}";
			find("-value").value = ${JSON.stringify(question.initial ?? "")};
			find("-label").textContent = "${question.field === "auth" ? "Password" : "Answer"}";
			find("-accept").textContent = ${JSON.stringify(question.accept ?? "")};
			find("-accept").hidden = ${!question.accept};
			find("-cancel").textContent = ${JSON.stringify(question.cancel ?? "Cancel")};
			find("-cancel").href = "${controls}?id=${id}&cancel=1";
			find("-form input[name=id]").value = "${id}";
		}`);
		host.changed();
	};
	const site = (url: string) => URL.parse(url)?.host || "This page";
	page.on("login", (event, details, auth, callback) => {
		event.preventDefault();
		if (auth.isProxy || !host.human()) {
			callback();
			host.refused(
				auth.isProxy
					? "This tab can’t sign in to a network proxy. Check your network settings."
					: "Only you can answer a site’s sign-in prompt. Take control and reload to sign in.",
			);
			return;
		}
		show({
			title: "Sign in to this site",
			site: site(details.url),
			detail: auth.realm.slice(0, 300),
			field: "auth",
			accept: "Sign in",
			answer: (ok, password, username) =>
				ok ? callback(username, password) : callback(),
		});
	});
	page.on(
		"certificate-error",
		(event, url, error, _certificate, callback, main) => {
			if (!main || !host.human()) return;
			event.preventDefault();
			const reason = certificateReasons.get(error);
			const allowed = Boolean(reason && localCertificateUrl(url));
			show({
				title: "This connection isn’t private",
				site: site(url),
				detail: `${reason ?? `Certificate error: ${error}.`} ${
					allowed
						? "Continue only if you trust this server."
						: "This certificate can’t be bypassed here. Check the address or contact the site owner."
				}`,
				accept: allowed ? "Continue to site" : undefined,
				cancel: "Don’t continue",
				answer(ok) {
					if (allowed && ok) {
						const origins =
							acceptedCertificates.get(page.session) ?? new Set<string>();
						origins.add(new URL(url).origin);
						acceptedCertificates.set(page.session, origins);
					}
					callback(allowed && ok);
				},
			});
		},
	);

	page.ipc.on(
		"browser-tab-dialog",
		(event, type: unknown, message: unknown, initial: unknown) => {
			if (
				(type !== "alert" && type !== "confirm" && type !== "prompt") ||
				typeof message !== "string" ||
				typeof initial !== "string" ||
				!event.senderFrame
			) {
				event.returnValue = null;
				return;
			}
			if (!host.human()) {
				event.returnValue = null;
				host.refused(
					"A site dialog was dismissed. Take control to answer the site yourself.",
				);
				return;
			}
			show({
				title: type === "prompt" ? "This site asks" : "This site says",
				site: site(event.senderFrame.url),
				detail: message.slice(0, 4000),
				accept: "OK",
				cancel: type === "alert" ? "Dismiss" : undefined,
				field: type === "prompt" ? "prompt" : undefined,
				initial: initial.slice(0, 4096),
				answer: (ok, value) => {
					event.returnValue = type === "prompt" ? (ok ? value : null) : ok;
				},
			});
		},
	);
	page.on("will-prevent-unload", (event) => {
		if (approved) {
			approved = false;
			event.preventDefault();
			return;
		}
		if (!host.human()) {
			host.refused(
				"The site asked whether to leave. Take control to answer it.",
			);
			return;
		}
		// Electron requires a synchronous answer to the original unload.
		// Replay only commands from the toolbar; a site's action may be a POST.
		const retry = pending;
		pending = undefined;
		show({
			title: "Leave this page?",
			site: site(page.getURL()),
			detail: retry
				? "Changes you made may not be saved."
				: "Changes you made may not be saved. To leave, use the address bar, Back, or close the tab.",
			accept: retry ? "Leave" : undefined,
			cancel: "Stay",
			answer(ok) {
				if (!ok || !retry || page.isDestroyed()) return;
				approved = true;
				retry();
			},
		});
	});
	function clearNavigation() {
		pending = undefined;
		approved = false;
	}
	page.on("did-stop-loading", clearNavigation);
	page.on("will-frame-navigate", (event) => {
		if (event.isMainFrame) clearNavigation();
	});
	page.on("did-start-navigation", (event) => {
		if (!event.isMainFrame) return;
		if (event.isSameDocument) clearNavigation();
		else answer(false);
	});
	return {
		get waiting() {
			return Boolean(current);
		},
		acceptedCertificate(url: URL | null) {
			return Boolean(
				url && acceptedCertificates.get(page.session)?.has(url.origin),
			);
		},
		cancel: () => answer(false),
		navigate(action: () => void) {
			answer(false);
			approved = false;
			pending = action;
			action();
		},
		handle(target: URL) {
			if (`${target.origin}${target.pathname}` !== controls) return false;
			const id = target.searchParams.get("id");
			if (!current || id !== current.id) return true;
			if (target.searchParams.has("cancel")) answer(false);
			else if (current.accept && !current.field) answer(true);
			else if (current.accept) {
				// No credentials in the URL or in renderer-to-page messages.
				void chrome
					.executeJavaScript(`(() => {
					if (document.querySelector("#tab-question").dataset.id !== ${JSON.stringify(id)}) return null;
					const value = document.querySelector("#tab-question-value");
					const user = document.querySelector("#tab-question-user input");
					const result = [value.value, user.value];
					value.value = user.value = "";
					return result;
				})()`)
					.then((fields: [string, string] | null) => {
						if (fields && current?.id === id && host.human())
							answer(true, ...fields);
					})
					.catch(() => {});
			}
			return true;
		},
	};
}
