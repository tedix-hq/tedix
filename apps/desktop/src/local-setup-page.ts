import type { UpdateView } from "./api";
import { SUGGESTED_LOCAL_MODEL } from "@tedix/api-contract/schemas/local-model";
import type { discoverLocalModels } from "./local-model-scan";
import { basename } from "node:path";
import { type ApiKeyProvider, apiKeyLabel } from "./local-api-keys";
import type { CloudflareAccount } from "./local-service";

export const actionOrigin = "tedix-local:";
export const toolbarHeight = 52;

function escape(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function action(name: string, label: string, primary = false) {
	return `<a class="${primary ? "primary" : ""}" href="${actionOrigin}//${name}">${label}</a>`;
}

export function setupPageUrl(body: string) {
	const html = `<!doctype html><meta charset="utf-8">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action tedix-local:">
		<meta name="viewport" content="width=device-width, initial-scale=1">
		<title>Tedix on this Mac</title><style>
		:root{color-scheme:light dark;--bg:light-dark(#fbfbfb,#030303);--text:light-dark(#171717,#f5f5f5);--muted:light-dark(#606060,#b0b0b0);--line:light-dark(#e9e9e9,#262626);--brand:light-dark(#7c3aed,#a68bff);--on-brand:light-dark(#fff,#030303)}
		body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:var(--text);background:var(--bg)}
		main{max-width:34rem;margin:12vh auto;padding:0 1.5rem;overflow-wrap:anywhere}
		h1{font-size:28px;font-weight:500;line-height:1.15;letter-spacing:-.02em;margin:0 0 .75rem}
		h2{font-size:13px;font-weight:600;color:var(--muted);margin:1.75rem 0 .5rem}
		p{margin:.5rem 0 1rem;color:var(--muted)} p strong{color:var(--text)}
		a,button{display:inline-block;padding:.45rem .8rem;border:1px solid var(--line);border-radius:8px;text-decoration:none;color:var(--text);background:transparent;font:inherit;font-weight:550;cursor:pointer}
		a.primary,button.primary{color:var(--on-brand);background:var(--brand);border-color:var(--brand)}
		a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--brand);outline-offset:3px}
		details{margin:0 0 1rem;color:var(--muted)} summary{cursor:pointer;width:max-content} details.error p{font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;user-select:text}
		nav,.actions{display:flex;gap:.55rem;align-items:center;flex-wrap:wrap}
		nav{height:${toolbarHeight}px;box-sizing:border-box;padding:0 12px;border-bottom:1px solid var(--line)}
		nav{flex-wrap:nowrap}
		nav span{flex-shrink:99;margin-right:auto;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} nav a{padding:.26rem .6rem;flex:none}
		nav .update{flex:0 1 auto;margin:0;padding:.26rem .3rem;border-color:transparent;font-weight:400;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis} nav a.update{text-decoration:underline} nav a.update:hover{color:var(--text)}
		label{display:grid;gap:.25rem;margin:.75rem 0}
		input,select{padding:.45rem;font:inherit;background:transparent;color:var(--text);border:1px solid var(--line);border-radius:8px}
		.track{height:5px;border-radius:8px;overflow:hidden;background:color-mix(in srgb,var(--brand) 20%,var(--bg));margin:1.25rem 0}
		.track::before{content:"";display:block;width:35%;height:100%;background:var(--brand);border-radius:8px;animation:sweep 1.65s ease-in-out infinite alternate}
		@keyframes sweep{to{transform:translateX(186%)}}
		@media(prefers-reduced-motion:reduce){.track::before{animation:none}}
		</style>${body}`;
	return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** The same startup screen serves Chat and folder workspaces. */
export function progressPage(
	message: string,
	detail = "The first start can take a few minutes.",
) {
	return `<main><h1>Opening Tedix OS</h1><div role="status"><p>${escape(message)}…</p><div class="track" aria-hidden="true"></div><p>${escape(detail)}</p></div>${action("back", "Cancel")}</main>`;
}

/** A short reason, with the technical part folded away. */
export function errorPage(
	message: string,
	retry: "start" | "reload" | "folder" | "cloudflare" | "chat",
	details?: string,
) {
	const more = details
		? `<details class="error"><summary>Details</summary><p>${escape(details)}</p></details>`
		: "";
	return `<main><h1>Couldn’t open Tedix OS</h1><p>${escape(message)}</p>${more}<div class="actions">${action(retry, "Try again", true)}${action("choose", "Options")}${action("back", "Sign in or change setup")}</div></main>`;
}

/**
 * The folder and the optional AI choices. The first open goes straight to
 * the folder picker, so this page is only reached from Options or an error.
 * The model, key and Cloudflare controls stay behind Advanced, closed unless
 * `advanced` is set.
 */
export function folderOptionsPage(
	folder: string | undefined,
	message: string,
	keychainAvailable: boolean,
	servers: (Awaited<ReturnType<typeof discoverLocalModels>>[number] & {
		chatOnly: Set<string>;
	})[] = [],
	selected = "",
	advanced = false,
	aiOn = false,
) {
	const choices = servers.flatMap(({ provider, label, port, ids, chatOnly }) =>
		ids.map((id) => {
			const key = `${provider}:${port}:${id}`;
			return `<option value="${escape(key)}" ${selected === key ? "selected" : ""}>${escape(label)} · ${escape(id)}${chatOnly.has(id) ? " (chat only)" : ""}</option>`;
		}),
	);
	const models = choices.length
		? `<form action="${actionOrigin}//models"><label>Local model<select name="model">${choices.join("")}</select></label><button class="primary">Open Chat</button></form>`
		: "";
	const chatOnly = servers.some((server) => server.chatOnly.size)
		? `<p>Models marked “chat only” can chat, but cannot read files or do tasks. In Ollama, ${SUGGESTED_LOCAL_MODEL} can do both.</p>`
		: "";
	const memory = servers
		.map((server) => server.memory)
		.filter((notice) => notice !== undefined)
		.map((notice) => `<p role="note"><strong>${escape(notice)}</strong></p>`)
		.join("");
	const ports = servers.length
		? `<details><summary>Local server ports</summary><form action="${actionOrigin}//ports">${servers.map(({ provider, label, port }) => `<label>${escape(label)}<input name="${provider}" type="number" min="1" max="65535" required value="${Number(port)}"></label>`).join("")}<button>Save and check models</button></form></details>`
		: "";
	const open = folder
		? action("start", `Open ${escape(basename(folder) || folder)}`, true)
		: "";
	return `<main><h1>${folder ? "Options" : "On this Mac"}</h1>
		<p>Each folder has its own workspace and tasks, kept on this Mac.${folder ? ` Folder: <strong>${escape(folder)}</strong>` : ""}</p>
		<div class="actions">${open}${action("folder", folder ? "Choose another folder" : "Choose a folder", !folder)}</div>
		<h2>AI (optional)</h2>
		<p>${aiOn ? "Chat is on. To use a different model, open Advanced." : `To turn AI on, open Advanced and use a model on this Mac${keychainAvailable ? " or your own key from Anthropic or OpenAI" : ""}.`}</p>
		${memory}<details id="advanced"${advanced ? " open" : ""}><summary>Advanced</summary>
		<p>Agents can edit files in the folder and send their contents to a provider, which may charge you.</p>
		<p role="status">${escape(message)}</p>
		${models}${chatOnly}${ports}<div class="actions">${action("advanced", "Check models")}${keychainAvailable ? action("keys", "API keys") : ""}${action("cloudflare", "Connect Cloudflare")}</div></details>
		<h2>Setup</h2>
		<div class="actions">${action("back", "Sign in or change setup")}</div></main>`;
}

const KEY_PROVIDERS: ApiKeyProvider[] = ["anthropic", "openai"];

export function keysPage(
	saved: { provider: ApiKeyProvider; hint: string }[],
	message: string,
) {
	const items = saved.map(
		({ provider, hint }) =>
			`<li>${escape(apiKeyLabel(provider))} ${escape(hint)} ${action(`key-remove?provider=${provider}`, "Remove")}</li>`,
	);
	return `<main><h1>API keys on this Mac</h1>
		<p>Tasks on this Mac can run on your own Anthropic or OpenAI key. Tedix keeps the key in this Mac’s Keychain, not in a file, and sends it only to its provider.</p>
		<p>When you sign in to Tedix, you can choose to move your keys to your organization or keep them on this Mac.</p>
		${items.length ? `<ul>${items.join("")}</ul>` : "<p>No keys saved yet.</p>"}
		<p role="status">${escape(message)}</p>
		<form action="${actionOrigin}//key-save">
			<label>Provider<select name="provider">${KEY_PROVIDERS.map((provider) => `<option value="${provider}">${escape(apiKeyLabel(provider))}</option>`).join("")}</select></label>
			<label>API key<input name="key" type="password" autocomplete="off" required minlength="20" maxlength="400"></label>
			<div class="actions"><button class="primary" type="submit">Check and save key</button>${action("advanced", "Back to options")}</div>
		</form></main>`;
}

export function cloudflarePage(
	accounts: CloudflareAccount[],
	signedOut = false,
) {
	const title = "Use Cloudflare for chat";
	const notice =
		"Chat requests send prompts and any content used for the reply to Cloudflare. Cloudflare may charge your account for these requests.";
	const back = action("advanced", "Back to options");
	const form = signedOut
		? `<p>Sign in to your Cloudflare account in your browser, then come back here.</p><div class="actions">${action("cloudflare-sign-in", "Sign in to Cloudflare", true)}${back}</div>`
		: `<form action="${actionOrigin}//cloudflare-start">
			<label>Cloudflare account<select name="account" required>${accounts.map(({ id, name }) => `<option value="${id}">${escape(name)}</option>`).join("")}</select></label>
			<label>AI Gateway name (optional)<input name="gateway" maxlength="64" pattern="[a-z0-9\\-]{1,64}" placeholder="For example, default"></label>
			<p>Leave the gateway blank to use Workers AI directly. AI Gateway limits and logging only apply when you choose a gateway.</p>
			<div class="actions"><button class="primary" type="submit">Enable billable chat</button>${back}</div>
		</form>`;
	return `<main><h1>${title}</h1><p>${notice}</p>${form}</main>`;
}

export type LocalUpdate = Pick<UpdateView, "kind" | "text" | "label">;

/** The update entry in the bar: a link while a click does something. */
function toolbarUpdate({ kind, text, label }: LocalUpdate) {
	if (kind === "hidden") return "";
	return kind === "working" || kind === "done"
		? `<span class="update" role="status">${escape(text)}</span>`
		: `<a class="update" href="${actionOrigin}//update" title="${escape(label)}">${escape(text)}</a>`;
}

export function workspaceToolbar(
	folder: string | undefined,
	chat: string,
	update: LocalUpdate,
	askNotices: boolean,
) {
	if (askNotices)
		return `<nav><span role="status">Get notified when a task on this Mac needs you?</span>${action("notices-on", "Turn on", true)}${action("notices-later", "Not now")}</nav>`;
	const name = folder ? escape(basename(folder) || folder) : "";
	const text = `On this Mac${name ? ` · ${name}` : ""} · ${chat}`;
	return `<nav><span title="${text}">${text}</span>${toolbarUpdate(update)}${action("folder", "Change folder")}${action("choose", "Options")}${action("back", "Sign in or change setup")}</nav>`;
}
