/**
 * The real widget runtime with a Home host whose "server" is localStorage,
 * so a turn started before a reload is still there afterwards: running until
 * its due time (or until the test releases it with `?controlled`), then
 * answered.
 */
const params = new URLSearchParams(location.search);
const RUN_MS = Number(params.get("runMs") ?? 4_000);
const STORE = "quick-chat-resume:runs";
type StoredRun = {
	runId: string;
	conversationId: string;
	text: string;
	dueAt: number;
	status: "running";
	answered: boolean;
};
const readRuns = (): StoredRun[] => {
	try {
		return JSON.parse(localStorage.getItem(STORE) ?? "[]") as StoredRun[];
	} catch {
		return [];
	}
};
const writeRuns = (runs: StoredRun[]) =>
	localStorage.setItem(STORE, JSON.stringify(runs));
const runsOf = (conversationId: string) =>
	readRuns().filter((run) => run.conversationId === conversationId);
const answerFor = (run: StoredRun) => `Answered after reload: ${run.text}`;
const wait = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const timer = setTimeout(resolve, Math.max(0, ms));
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(new DOMException("Aborted", "AbortError"));
		});
	});
const follow = async (run: StoredRun, signal?: AbortSignal) => {
	if (params.has("controlled")) {
		const response = await fetch("/browser-tests/quick-chat-complete", {
			signal,
		});
		if (!response.ok) throw new Error("Fixture completion failed.");
	} else {
		await wait(run.dueAt - Date.now(), signal);
	}
	writeRuns(
		readRuns().map((item) =>
			item.runId === run.runId ? { ...item, answered: true } : item,
		),
	);
	return { text: answerFor(run) };
};

const script = document.createElement("script");
script.type = "text/plain";
script.dataset.tedixTenant = "demo-resume";
document.head.append(script);
await import("../../widget/src/embed/embed.mjs");
(
	window as unknown as {
		Tedix: { init(options: Record<string, unknown>): void };
	}
).Tedix.init({
	script,
	branding: false,
	locale: "en-US",
	product: "Acme",
	themeMode: "light",
	preferenceKey: "person-1",
	session: async () => {
		throw Object.assign(new Error("No tedi is available to you here."), {
			code: "tedi_unavailable",
		});
	},
	home: {
		label: "Home",
		turn: async (input: {
			conversationId: string;
			text: string;
			signal?: AbortSignal;
		}) => {
			const run: StoredRun = {
				runId: crypto.randomUUID(),
				conversationId: input.conversationId,
				text: input.text,
				dueAt: Date.now() + RUN_MS,
				status: "running",
				answered: false,
			};
			writeRuns([...readRuns(), run]);
			return follow(run, input.signal);
		},
		transcript: async ({ conversationId }: { conversationId: string }) =>
			runsOf(conversationId).flatMap((run) => [
				{ role: "user", content: run.text },
				...(run.answered
					? [{ role: "assistant", content: answerFor(run) }]
					: []),
			]),
		openTurn: async ({ conversationId }: { conversationId: string }) => {
			const latest = runsOf(conversationId).at(-1);
			if (!latest || latest.answered) return null;
			return { runId: latest.runId, status: latest.status };
		},
		resume: async (input: { runId: string; signal?: AbortSignal }) => {
			const run = readRuns().find((item) => item.runId === input.runId);
			if (!run) throw new Error("Unknown run");
			return follow(run, input.signal);
		},
	},
});
