import { draftAccount, SAVED_FILE_DRAFTS } from "./chat-draft-storage";
import type { AppRuntimeDraft } from "./app-runtime-host-types";

/** This page load. It holds a lock of this name until it is gone. */
const PAGE = crypto.randomUUID();
const lockName = (page: string) => `tedix.file-draft.${page}`;
/** Local storage is small and shared with unsent messages. */
const MAX_CHARS = 1_500_000;
/** Edits nobody came back for are removed after this long. */
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

const prefix = (account: string) =>
	`${SAVED_FILE_DRAFTS}${encodeURIComponent(account)}.`;

function ownKey(key: string): string | null {
	const account = draftAccount();
	return account ? `${prefix(account)}${PAGE}.${key}` : null;
}

/**
 * File edits not saved yet. A copy in local storage outlives a closed tab, a
 * crash or a quit, so opening the file again brings the edits back. Every
 * page load writes its own copy and takes over only those of pages that are
 * gone: edits another open window is still saving would land in the file twice.
 */
export class FileDrafts extends Map<string, AppRuntimeDraft> {
	#held = false;

	override set(key: string, draft: AppRuntimeDraft) {
		super.set(key, draft);
		try {
			const own = ownKey(key);
			if (!own) return this;
			this.#hold();
			const text = JSON.stringify({ at: Date.now(), draft });
			// An older copy is worth more than none.
			if (text.length <= MAX_CHARS) localStorage.setItem(own, text);
		} catch {
			// Saving the file is the main path; this copy is the safety net.
		}
		return this;
	}

	override delete(key: string) {
		try {
			const own = ownKey(key);
			if (own) localStorage.removeItem(own);
		} catch {
			// Without storage there is no copy to remove.
		}
		return super.delete(key);
	}

	/** Brings back the newest edits a page that is gone left for this file. */
	async recover(key: string): Promise<void> {
		const account = draftAccount();
		if (this.has(key) || !account || !ownKey(key) || !navigator.locks) return;
		this.#hold();
		// One window at a time, so two that open together do not both take it.
		await navigator.locks.request(lockName("recover"), async () => {
			const { held = [] } = await navigator.locks.query();
			const open = new Set(held.map(({ name }) => name));
			const start = prefix(account);
			for (const name of Object.keys(localStorage))
				if (
					name.startsWith(start) &&
					Date.now() - parse(localStorage.getItem(name)).at > KEPT_MS
				)
					localStorage.removeItem(name);
			const left = Object.keys(localStorage)
				.filter((name) => name.startsWith(start) && name.endsWith(`.${key}`))
				.filter((name) => {
					const page = name.slice(start.length, -(key.length + 1));
					return (
						page.length === PAGE.length &&
						(page === PAGE || !open.has(lockName(page)))
					);
				})
				.map((name) => ({ name, ...parse(localStorage.getItem(name)) }))
				.sort((a, b) => b.at - a.at)[0];
			// Edits typed while this waited are newer.
			if (!left || this.has(key)) return;
			localStorage.removeItem(left.name);
			if (left.draft) this.set(key, left.draft);
		});
	}

	#hold() {
		if (this.#held || !navigator.locks) return;
		this.#held = true;
		// Shared: every workspace opened in this page holds it.
		void navigator.locks
			.request(lockName(PAGE), { mode: "shared" }, () => new Promise(() => {}))
			.catch(() => undefined);
	}
}

function parse(text: string | null): { at: number; draft?: AppRuntimeDraft } {
	try {
		const value = JSON.parse(text ?? "") as {
			at: number;
			draft: AppRuntimeDraft;
		};
		if (Number.isFinite(value.at) && value.draft?.content?.kind) return value;
	} catch {
		// A damaged copy is dropped below.
	}
	return { at: 0 };
}
