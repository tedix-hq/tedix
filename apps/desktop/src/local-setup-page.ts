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
		:root{color-scheme:light dark}
		body{margin:0;font:15px/1.5 system-ui;color:CanvasText;background:Canvas}
		main{max-width:38rem;margin:10vh auto;padding:0 1.5rem;overflow-wrap:anywhere}
		h1{font-size:2rem;line-height:1.17;letter-spacing:-.03em;margin:0 0 .6rem}
		p{margin:.5rem 0 1.15rem}
		a,button{display:inline-block;padding:.5rem .8rem;border:1px solid color-mix(in srgb,CanvasText 24%,Canvas);border-radius:.6rem;text-decoration:none;color:CanvasText;background:Canvas;font:inherit;font-weight:600;cursor:pointer}
		a.primary,button.primary{color:white;background:#3c50c9;border-color:#3c50c9}
		a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid #5267ea;outline-offset:3px}
		nav,.actions{display:flex;gap:.55rem;align-items:center;flex-wrap:wrap}
		nav{height:${toolbarHeight}px;box-sizing:border-box;padding:0 12px;border-bottom:1px solid color-mix(in srgb,CanvasText 20%,Canvas)}
		nav{flex-wrap:nowrap}
		nav span{margin-right:auto;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} nav a{padding:.26rem .6rem;flex:none}
		label{display:grid;gap:.25rem;margin:.75rem 0}
		input,select{padding:.45rem;font:inherit;background:Canvas;color:CanvasText;border:1px solid color-mix(in srgb,CanvasText 35%,Canvas);border-radius:.4rem}
		.track{height:5px;border-radius:8px;overflow:hidden;background:color-mix(in srgb,#5368ec 24%,Canvas);margin:1.25rem 0}
		.track::before{content:"";display:block;width:35%;height:100%;background:#5368ec;border-radius:8px;animation:sweep 1.65s ease-in-out infinite alternate}
		@keyframes sweep{to{transform:translateX(186%)}}
		@media(prefers-reduced-motion:reduce){.track::before{animation:none}}
		</style>${body}`;
	return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function progressPage(
	message: string,
	detail = "Tedix on this Mac can take a few minutes to open the first time.",
) {
	return `<main><h1>Opening Tedix on this Mac</h1><div role="status"><p>${escape(message)}…</p><div class="track" aria-hidden="true"></div><p>${escape(detail)}</p></div>${action("back", "Back to setup")}</main>`;
}

export function errorPage(
	message: string,
	retry: "start" | "reload" | "folder" | "cloudflare",
) {
	return `<main><h1>Couldn’t open Tedix on this Mac</h1><p>${escape(message)}</p><div class="actions">${action(retry, "Try again", true)}${action("choose", "Folder options")}${action("back", "Back to setup")}</div></main>`;
}

export function folderOptionsPage(
	folder: string | undefined,
	message: string,
	keychainAvailable: boolean,
) {
	return `<main><h1>${folder ? "Folder options" : "Choose a folder"}</h1>
		<p>Each folder has its own workspace on this Mac. For a first try, create an empty folder in the next window.</p>
		<p>In <strong>Tasks</strong>, try “Draft a checklist for my next trip.” Under <strong>Run with</strong>, keep <strong>Me</strong> to save it for yourself or choose an agent. Choose <strong>Post task</strong>, then <strong>Accept task</strong> to start the agent.</p>
		<p>${folder ? `Folder: <strong>${escape(folder)}</strong>` : "No folder chosen yet."}</p>
		<p role="status">${escape(message)}</p>
		<div class="actions">${folder ? action("start", `Open ${escape(basename(folder) || folder)}`, true) : ""}${action("folder", folder ? "Choose another folder" : "Choose a folder", !folder)}${action("models", "Chat on this Mac")}${keychainAvailable ? action("keys", "API keys") : ""}${action("choose", "Check again")}${action("cloudflare", "Connect Cloudflare")}${action("back", "Back to setup")}</div></main>`;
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
			<div class="actions"><button class="primary" type="submit">Check and save key</button>${action("choose", "Back to options")}</div>
		</form></main>`;
}

export function cloudflarePage(
	accounts: CloudflareAccount[],
	signedOut = false,
) {
	const title = "Use Cloudflare for chat";
	const notice =
		"Chat requests send prompts and any content used for the reply to Cloudflare. Cloudflare may charge your account for these requests.";
	const back = action("choose", "Back to options");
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

export function workspaceToolbar(folder: string | undefined, chat: string) {
	const name = folder ? escape(basename(folder) || folder) : "";
	return `<nav><span>On this Mac${name ? ` · ${name}` : ""} · ${chat}</span>${action("folder", "Change folder")}${action("models", "Chat on this Mac")}${action("choose", "Options")}${action("back", "Back to setup")}</nav>`;
}
