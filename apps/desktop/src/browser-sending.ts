import { holdDebugger, releaseDebugger } from "./page-debugger";

/** How long after an allowed step its own form may still be sent. */
const ALLOWED_MS = 10_000;

/**
 * Holds back a form that loads a new page while a tedi has control, whatever
 * button or script sent it. `ask` calls back with the person's answer.
 */
export function holdSending(
	page: Electron.WebContents,
	ask: (to: string, answered: (allowed: boolean) => void) => void,
) {
	const user = {};
	let on = false;
	let allowedUntil = 0;
	let applied: Promise<boolean> = Promise.resolve(true);
	const send = (method: string, params?: object) =>
		page.debugger.sendCommand(method, params);
	/** One form goes with each step that the person allowed. */
	function passes() {
		const allowed = Date.now() < allowedUntil;
		allowedUntil = 0;
		return allowed;
	}
	function onMessage(_event: unknown, method: string, params: any) {
		if (method !== "Fetch.requestPaused") return;
		const { requestId, request } = params;
		const go = (allowed: boolean) => {
			if (page.isDestroyed() || !page.debugger.isAttached()) return;
			void (
				allowed
					? send("Fetch.continueRequest", { requestId })
					: send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
			).catch(() => {});
		};
		if (!on || /^(GET|HEAD)$/.test(request.method)) return go(true);
		if (passes()) return go(true);
		ask(URL.parse(request.url)?.host ?? "another site", go);
	}
	async function apply(next: boolean) {
		try {
			if (next) {
				holdDebugger(page, user);
				page.debugger.on("message", onMessage);
				await send("Fetch.enable", {
					patterns: [{ resourceType: "Document", requestStage: "Request" }],
				});
			} else {
				page.debugger.off("message", onMessage);
				if (page.debugger.isAttached()) await send("Fetch.disable");
				releaseDebugger(page, user);
			}
			return true;
		} catch {
			return false;
		}
	}
	page.debugger.on("detach", () => {
		if (on) applied = Promise.resolve(false);
	});
	return {
		/** While a tedi has control. It may take a step only once `ready` says so. */
		set(next: boolean) {
			if (next === on || page.isDestroyed()) return;
			on = next;
			allowedUntil = 0;
			applied = applied.then(() => apply(next));
		},
		ready: () => applied,
		passes,
		/** The person allowed a step; the form it sends is part of it. */
		allowNext() {
			allowedUntil = Date.now() + ALLOWED_MS;
		},
	};
}
