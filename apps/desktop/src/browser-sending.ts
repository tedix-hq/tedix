import type { FormContent } from "./browser-page";
import { holdDebugger, releaseDebugger } from "./page-debugger";

/** How long an allowed step may take to send its own form. */
const ALLOWED_MS = 10_000;
/** How long a form may still be on its way once the step is done. */
const FINISH_MS = 500;

/** What a page is about to send. */
export type Submission = {
	url: string;
	/** The Content-Type header. */
	type: string;
	/** Undefined when Chromium does not say all of it. */
	body: string | undefined;
};

/** The body Chromium makes of this form; undefined when that is not certain. */
function bodyOf({ entries, enctype }: FormContent, type: string) {
	const [kind, ...rest] = type.split(";");
	if (kind?.trim().toLowerCase() !== enctype) return;
	if (enctype === "application/x-www-form-urlencoded")
		return new URLSearchParams(
			entries.map(({ name, value }) => [name, value]),
		).toString();
	const boundary = /boundary="?([^";]+)/i.exec(rest.join(";"))?.[1];
	if (!boundary) return;
	const quoted = (name: string) =>
		name.replaceAll("\r", "%0D").replaceAll("\n", "%0A").replaceAll('"', "%22");
	return `${entries
		.map(
			({ name, value, noFile }) =>
				`--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"${
					noFile
						? '; filename=""\r\nContent-Type: application/octet-stream'
						: ""
				}\r\n\r\n${value}\r\n`,
		)
		.join("")}--${boundary}--\r\n`;
}
/** Whether this is the form as it was when the person was asked. */
export function sameSubmission(form: FormContent, sent: Submission) {
	return (
		sent.body !== undefined &&
		sent.url.split("#")[0] === form.url &&
		sent.body === bodyOf(form, sent.type)
	);
}

function submissionOf(request: any): Submission {
	const parts: { bytes?: string }[] | undefined = request.postDataEntries;
	const type = Object.entries(request.headers as Record<string, string>).find(
		([name]) => name.toLowerCase() === "content-type",
	)?.[1];
	return {
		url: request.url,
		type: type ?? "",
		// A part without bytes is a file, whose content nobody can compare.
		body: parts?.every((part) => part.bytes !== undefined)
			? Buffer.concat(
					parts.map((part) => Buffer.from(part.bytes!, "base64")),
				).toString()
			: request.hasPostData
				? undefined
				: "",
	};
}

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
	/** The one form that goes with the step the person allowed. */
	let allowed: { form: FormContent; until: number; used: () => void } | null =
		null;
	let applied: Promise<boolean> = Promise.resolve(true);
	const send = (method: string, params?: object, frame?: string) =>
		page.debugger.sendCommand(method, params, frame);
	/** Frames of other sites that are not watched yet. */
	const joining = new Set<Promise<unknown>>();
	/** Watches the page, or a frame of another site, and the frames in it. */
	async function watch(frame?: string) {
		await send(
			"Fetch.enable",
			{ patterns: [{ resourceType: "Document", requestStage: "Request" }] },
			frame,
		);
		// Chromium keeps those frames apart, so each has its own connection. It
		// waits until it is watched.
		await send(
			"Target.setAutoAttach",
			{
				autoAttach: true,
				waitForDebuggerOnStart: true,
				flatten: true,
				filter: [{ type: "iframe" }],
			},
			frame,
		);
	}
	async function join(frame: string) {
		// It can be gone by now, and then it sends nothing.
		await watch(frame).catch(() => {});
		await send("Runtime.runIfWaitingForDebugger", {}, frame).catch(() => {});
	}
	function forget() {
		allowed?.used();
		allowed = null;
	}
	/** Lets exactly the allowed form through, once. */
	function passes(sent: Submission) {
		if (
			!allowed ||
			Date.now() >= allowed.until ||
			!sameSubmission(allowed.form, sent)
		)
			return false;
		forget();
		return true;
	}
	function onMessage(
		_event: unknown,
		method: string,
		params: any,
		frame?: string,
	) {
		if (method === "Target.attachedToTarget") {
			const joined = join(params.sessionId).finally(() =>
				joining.delete(joined),
			);
			joining.add(joined);
			return;
		}
		if (method !== "Fetch.requestPaused") return;
		const { requestId, request } = params;
		const go = (allowed: boolean) => {
			if (page.isDestroyed() || !page.debugger.isAttached()) return;
			void (
				allowed
					? send("Fetch.continueRequest", { requestId }, frame || undefined)
					: send(
							"Fetch.failRequest",
							{ requestId, errorReason: "Aborted" },
							frame || undefined,
						)
			).catch(() => {});
		};
		if (!on || /^(GET|HEAD)$/.test(request.method)) return go(true);
		if (passes(submissionOf(request))) return go(true);
		ask(URL.parse(request.url)?.host ?? "another site", go);
	}
	async function apply(next: boolean) {
		try {
			if (next) {
				holdDebugger(page, user);
				page.debugger.on("message", onMessage);
				await watch();
			} else {
				page.debugger.off("message", onMessage);
				if (page.debugger.isAttached()) {
					// The frames' own connections end with this.
					await send("Target.setAutoAttach", {
						autoAttach: false,
						waitForDebuggerOnStart: false,
						flatten: true,
					});
					await send("Fetch.disable");
				}
				releaseDebugger(page, user);
			}
			return true;
		} catch {
			return false;
		}
	}
	page.debugger.on("detach", () => {
		forget();
		if (on) applied = Promise.resolve(false);
	});
	// The document that the person was asked about is gone.
	page.on("did-navigate", forget);
	return {
		/** While a tedi has control. It may take a step only once `ready` says so. */
		set(next: boolean) {
			if (next === on || page.isDestroyed()) return;
			on = next;
			forget();
			applied = applied.then(() => apply(next));
		},
		async ready() {
			const watched = await applied;
			while (joining.size) await Promise.all(joining);
			return watched;
		},
		passes,
		/**
		 * The person allowed a step; `form` is what it sends, if that is known.
		 * Returns how the step ends the permission: at once, or as `finished`
		 * once the form had time to leave.
		 */
		allow(form: FormContent | null) {
			forget();
			if (!on || !form) return async () => {};
			const { promise, resolve } = Promise.withResolvers<void>();
			const mine = { form, until: Date.now() + ALLOWED_MS, used: resolve };
			allowed = mine;
			return async (finished: boolean) => {
				if (finished && allowed === mine)
					await Promise.race([
						promise,
						new Promise((resolve) => setTimeout(resolve, FINISH_MS)),
					]);
				if (allowed === mine) forget();
			};
		},
	};
}
