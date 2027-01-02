import { redactSupportText } from "@tedix/api-contract/utils/support-report";

const LIMIT = 50;
const sensitive =
	/cookie|authorization|bearer|basic\s|password|passwd|secret|token|session|api[-_ ]?key|private[-_ ]?key|credential|csrf|jwt|signature|otp|passcode|auth[-_ ]?key|access[-_ ]?key|client[-_ ]?id|[a-z0-9_+-]{24,}/i;

// A log may contain a whole serialized request. Drop suspect messages before
// buffering or filtering, so the filter cannot probe the original text.
function safeMessage(message: string) {
	if (
		message.length > 500 ||
		sensitive.test(message) ||
		/[?@=\\{}\[\]\r\n]|:\/\//.test(message)
	)
		return null;
	return redactSupportText(message);
}

type Done =
	| Electron.OnCompletedListenerDetails
	| Electron.OnErrorOccurredListenerDetails;
type Observer = {
	start: (event: Electron.OnBeforeRequestListenerDetails) => void;
	finish: (event: Done) => void;
	allowsRequest?: BrowserRequestGate;
};
export type BrowserRequestGate = (
	event: Electron.OnBeforeRequestListenerDetails,
) => boolean;

// Electron permits one listener per event in each browser partition. A saved
// sign-in partition can serve several tabs, each with a separate control grant.
const partitions = new WeakMap<Electron.Session, Map<number, Observer>>();
function observe(page: Electron.WebContents, observer: Observer) {
	const { session, id } = page;
	const web = session.webRequest;
	const tabs = partitions.get(session) ?? new Map<number, Observer>();
	if (!tabs.size) {
		partitions.set(session, tabs);
		const filter = { urls: ["https://*/*"] };
		const start = (
			event: Electron.OnBeforeRequestListenerDetails,
			reply: (answer: Electron.CallbackResponse) => void,
		) => {
			const tab = tabs.get(event.webContentsId ?? -1);
			// A private agent partition also covers its workers. The persistent
			// profile's proxy covers workers without a WebContents ID.
			const gate =
				tab?.allowsRequest ??
				(!session.isPersistent() && tabs.size === 1
					? tabs.values().next().value?.allowsRequest
					: undefined);
			let cancel = Boolean(gate);
			try {
				cancel = gate ? !gate(event) : false;
				if (!cancel) tab?.start(event);
			} finally {
				reply({ cancel });
			}
		};
		web.onBeforeRequest(start);
		const finish = (event: Done) =>
			tabs.get(event.webContentsId ?? -1)?.finish(event);
		web.onCompleted(filter, finish);
		web.onErrorOccurred(filter, finish);
	}
	tabs.set(id, observer);
	return () => {
		tabs.delete(id);
		if (!tabs.size) {
			web.onBeforeRequest(null);
			web.onCompleted(null);
			web.onErrorOccurred(null);
			partitions.delete(session);
		}
	};
}

/** One control grant, never a profile or the person's DevTools history. */
export function tabDiagnostics(
	page: Electron.WebContents,
	currentOrigin: () => string,
	active: () => boolean,
	allowsRequest?: BrowserRequestGate,
) {
	const messages: { level: string; message: string }[] = [];
	const requests: {
		method: string;
		address: string;
		status: number | null;
		durationMs: number;
		failed: boolean;
	}[] = [];

	const pending = new Map<number, number>();
	function clear() {
		messages.length = requests.length = 0;
		pending.clear();
	}
	function log(
		event: Electron.Event<Electron.WebContentsConsoleMessageEventParams>,
	) {
		if (
			!active() ||
			event.frame !== page.mainFrame ||
			event.frame.origin !== currentOrigin()
		)
			return;
		const message = safeMessage(event.message);
		if (!message) return;
		messages.push({ level: event.level, message });
		if (messages.length > LIMIT) messages.shift();
	}

	const observer: Observer = {
		allowsRequest,
		start(event) {
			const origin = currentOrigin();
			pending.delete(event.id);
			if (
				!active() ||
				event.frame !== page.mainFrame ||
				(event.initiatorOrigin && event.initiatorOrigin !== origin) ||
				URL.parse(event.url)?.origin !== origin
			)
				return;
			if (pending.size >= LIMIT) pending.delete(pending.keys().next().value!);
			pending.set(event.id, performance.now());
		},
		finish(event) {
			const origin = currentOrigin();
			const { method, id } = event;
			const start = pending.get(id);
			pending.delete(id);
			if (start === undefined || !active() || event.frame !== page.mainFrame)
				return;
			const url = URL.parse(event.url);
			if (
				!url ||
				url.origin !== origin ||
				!/^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)$/.test(method)
			)
				return;
			const path = url.pathname;
			const address =
				origin +
				(path.length > 240 ||
				sensitive.test(path) ||
				redactSupportText(path) !== path ||
				/[^a-z0-9/_.-]/i.test(path)
					? "/[redacted]"
					: path);
			const status = "statusCode" in event ? event.statusCode : null;
			requests.push({
				method,
				address,
				status,
				durationMs: Math.max(0, Math.round(performance.now() - start)),
				failed: status === null || status >= 400,
			});
			if (requests.length > LIMIT) requests.shift();
		},
	};
	const remove = observe(page, observer);
	function stop() {
		clear();
		page.off("console-message", log);
		page.off("destroyed", stop);
		remove();
	}
	page.on("console-message", log);
	page.once("destroyed", stop);
	return {
		clear,
		stop,
		console(text = "") {
			const needle = text.toLowerCase();
			return JSON.stringify({
				messages: messages.filter((row) =>
					row.message.toLowerCase().includes(needle),
				),
			});
		},
		network(failedOnly = false) {
			return JSON.stringify({
				requests: requests.filter((row) => !failedOnly || row.failed),
			});
		},
	};
}
