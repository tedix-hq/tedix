import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { AppRuntimeDraft } from "./app-runtime-host-types";

type Page = typeof import("./file-draft-storage") &
	typeof import("./chat-draft-storage");

/** Names of the locks open pages hold, as the browser reports them. */
let held: string[];

async function openPage(account = "ana") {
	vi.resetModules();
	const page: Page = {
		...(await import("./file-draft-storage")),
		...(await import("./chat-draft-storage")),
	};
	page.openChatDrafts(account);
	return new page.FileDrafts();
}

const draft = (text: string): AppRuntimeDraft => ({
	revision: 1,
	content: canonicalizeOutputContent({
		kind: "document",
		blocks: [{ type: "paragraph", text }],
	}),
});
const quit = () => {
	held = [];
	sessionStorage.clear();
};

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	held = [];
	vi.stubGlobal("navigator", {
		userAgent: "Mozilla/5.0 TedixDesktop/0.1.146",
		locks: {
			query: async () => ({ held: held.map((name) => ({ name })) }),
			request: async (name: string, ...rest: unknown[]) => {
				if (rest.length === 2) return void held.push(name);
				return (rest[0] as () => unknown)();
			},
		},
	});
});
afterEach(() => vi.unstubAllGlobals());

it("brings unsaved file edits back after a quit, once", async () => {
	(await openPage()).set("file", draft("typed"));
	quit();
	const next = await openPage();
	await next.recover("file");
	expect(next.get("file")).toEqual(draft("typed"));
	// Saved now: nothing returns after the next quit.
	next.delete("file");
	quit();
	const last = await openPage();
	await last.recover("file");
	expect(last.has("file")).toBe(false);
});

it("leaves edits another open window is still saving to that window", async () => {
	const first = await openPage();
	first.set("file", draft("first"));
	const second = await openPage();
	await second.recover("file");
	expect(second.has("file")).toBe(false);
	second.set("file", draft("second"));
	second.delete("file");
	quit();
	const next = await openPage();
	await next.recover("file");
	expect(next.get("file")).toEqual(draft("first"));
});

it("never shows them to the next account", async () => {
	(await openPage()).set("file", draft("private"));
	quit();
	const next = await openPage("ben");
	await next.recover("file");
	expect(next.has("file")).toBe(false);
	expect(JSON.stringify(localStorage)).not.toContain("private");
});
