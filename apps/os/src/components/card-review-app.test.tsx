import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { CardReviewConfigSchema } from "@tedix/api-contract/schemas/os-card-review";
import { DECISION_DECK_EXAMPLES } from "../../dev/decision-deck-fixture";
import { cardsContent } from "../../dev/local-output-content";
import { CardFaceContext } from "./deck-presentation-context";
import { CardReviewApp } from "./card-review-app";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { installLiveQueryUpdates } from "@/lib/live-changes";

const { notices } = vi.hoisted(() => {
	const queued: string[] = ["connected"];
	let wake: (() => void) | undefined;
	return {
		notices: {
			push(notice: string) {
				queued.push(notice);
				wake?.();
			},
			async *stream() {
				for (;;) {
					while (queued.length) yield queued.shift();
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			},
		},
	};
});
vi.mock("@/lib/api", () => ({
	osSupervisorStream: async () => notices.stream(),
	osApi: {
		osWorkspaces: {
			outputs: {
				list: vi.fn(),
				get: vi.fn(),
				setSheetRange: vi.fn(),
				history: vi.fn(),
			},
			schedules: { list: vi.fn(), runNow: vi.fn(), setPersonalAccess: vi.fn() },
		},
		personalResourceDelegations: { list: vi.fn() },
		learningFeedback: {
			model: vi.fn(),
			listInteractions: vi.fn().mockResolvedValue({ events: [] }),
			recordInteraction: vi.fn(),
			correct: vi.fn(),
		},
		userProfile: { getMine: vi.fn() },
		userSettings: { getContext: vi.fn(), getPreferences: vi.fn() },
		attention: { decideDeckCard: vi.fn() },
		workAgentSessions: { attention: vi.fn() },
	},
}));
vi.mock("@/components/decision-learning-feedback", () => ({
	DecisionLearningFeedback: () => null,
}));
vi.mock("@/lib/webmcp/use-app-webmcp-tools", () => ({
	useAppWebMcpTools: () => {},
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const outputId = "00000000-0000-4000-8000-000000000001";
const config = CardReviewConfigSchema.parse({
	version: 1,
	sources: [
		{
			label: "Practice",
			workspaceId: "00000000-0000-4000-8000-000000000002",
			cardSheetPrefix: "Practice cards",
			doIt: "approve",
			run: { skillId: "practice-rewrite" },
			columns: {
				number: "#",
				type: "Type",
				source: "Source",
				who: "Who",
				why: "Why",
				draft: "Draft",
				useful: "Useful?",
				reason: "Reason",
				done: "Did it?",
				action: "Action",
			},
		},
	],
});
const examples = DECISION_DECK_EXAMPLES.slice(0, 3);
function makeSheet() {
	if (cardsContent.kind !== "sheet")
		throw new Error("Expected card sheet fixture");
	return {
		...structuredClone(cardsContent),
		columns: [...cardsContent.columns, "Action"],
		rows: cardsContent.rows.map((row, index) => [
			...row.slice(0, 1),
			"opportunity",
			...row.slice(2),
			examples[index]!.proposal,
		]),
	};
}
let sheet = makeSheet();
let revision: number;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | undefined;
let client: QueryClient;
const detail = () => ({
	output: { id: outputId },
	currentRevision: { revision, content: structuredClone(sheet) },
});

beforeEach(() => {
	vi.resetAllMocks();
	localStorage.clear();
	sheet = makeSheet();
	revision = 1;
	vi.mocked(osApi.osWorkspaces.outputs.list).mockResolvedValue({
		items: [
			{
				id: outputId,
				kind: "sheet",
				status: "active",
				title: "Practice cards today",
				createdAt: new Date().toISOString(),
			},
		],
	} as never);
	vi.mocked(osApi.osWorkspaces.outputs.get).mockImplementation(
		async () => detail() as never,
	);
	vi.mocked(osApi.osWorkspaces.outputs.history).mockResolvedValue({
		revisions: [],
		pending: [],
		nextBeforeRevision: null,
	} as never);
	vi.mocked(osApi.userProfile.getMine).mockResolvedValue({
		id: "practice-viewer",
	} as never);
	vi.mocked(osApi.userSettings.getPreferences).mockResolvedValue({
		preferences: { timezone: "UTC" },
	} as never);
	vi.mocked(osApi.osWorkspaces.schedules.list).mockResolvedValue({ items: [] });
	vi.mocked(osApi.learningFeedback.model).mockResolvedValue({
		config: { enabled: false },
	} as never);
	vi.mocked(osApi.learningFeedback.recordInteraction).mockResolvedValue({
		event: { id: "practice-event" },
	} as never);
	vi.mocked(osApi.osWorkspaces.outputs.setSheetRange).mockImplementation(
		async (input) => {
			for (const [rowOffset, cells] of input.cells.entries()) {
				for (const [columnOffset, cell] of cells.entries()) {
					sheet.rows[input.startRow + rowOffset]![
						input.startColumn + columnOffset
					] = cell;
				}
			}
			revision += 1;
			return {
				output: { id: outputId },
				revision: detail().currentRevision,
			} as never;
		},
	);
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	client.clear();
	host.remove();
	vi.useRealTimers();
	vi.restoreAllMocks();
	localStorage.clear();
});
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
}
async function mount(reviewConfig = config, inDeck = true) {
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<CardFaceContext value={{ presentation: null, confidence: null }}>
					<CardReviewApp config={reviewConfig} inDeck={inDeck} />
				</CardFaceContext>
			</QueryClientProvider>,
		),
	);
	for (let i = 0; i < 5; i++) await flush();
}
function button(label: string) {
	const found = [...host.querySelectorAll("button")].find(
		(node) => node.textContent?.trim() === label,
	);
	expect(found, label).toBeDefined();
	return found!;
}
async function click(label: string) {
	await act(async () => button(label).click());
	await flush();
}
/** "Give feedback" and other quiet controls live in the card's "⋯" menu. */
async function chooseMenuItem(label: string) {
	const more = document.querySelector<HTMLButtonElement>(
		'button[aria-label="More actions"]',
	);
	expect(more).not.toBeNull();
	await act(async () => more!.click());
	const item = [
		...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
	].find((entry) => entry.textContent === label);
	expect(item, label).toBeDefined();
	await act(async () => item!.click());
}
function heading(index: number) {
	return host.querySelector(
		`section[aria-label="${examples[index]!.proposal}"]`,
	);
}
async function key(target: Element, value: string) {
	await act(async () =>
		target.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: value,
				bubbles: true,
				cancelable: true,
			}),
		),
	);
}
function textarea(label: string) {
	return host.querySelector<HTMLTextAreaElement>(
		`textarea[aria-label="${label}"]`,
	);
}
async function type(label: string, value: string) {
	const input = textarea(label)!;
	expect(input).not.toBeNull();
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function startCardRun() {
	await mount({
		...config,
		sources: [{ ...config.sources[0]!, doIt: "run_skill" }],
	});
	vi.mocked(osApi.osWorkspaces.schedules.runNow).mockResolvedValue({
		status: "started",
		runId: "practice-run",
	});
	vi.useFakeTimers();
	await act(async () => button(examples[0]!.proposal).click());
}

it("shows the Do it outcome after a failed sheet poll", async () => {
	await startCardRun();
	const read = vi.mocked(osApi.osWorkspaces.outputs.get).mockClear();
	read.mockRejectedValueOnce(new Error("Sheet temporarily unavailable"));
	await act(() => vi.advanceTimersToNextTimerAsync());
	expect(read).toHaveBeenCalled();
	expect(toast.error).not.toHaveBeenCalled();

	const outcome = "Draft is ready for review";
	sheet.rows[0]![sheet.columns.length] = outcome;
	sheet.columns.push("Result");
	revision += 1;
	await act(() => vi.advanceTimersByTimeAsync(5_000));
	expect(toast.success).toHaveBeenCalledWith(
		`${examples[0]!.proposal}: ${outcome}`,
	);
});

it("stops polling when Card Review closes during a sheet read", async () => {
	await startCardRun();
	const read = vi.mocked(osApi.osWorkspaces.outputs.get).mockClear();
	const pending =
		Promise.withResolvers<
			Awaited<ReturnType<typeof osApi.osWorkspaces.outputs.get>>
		>();
	read.mockReturnValueOnce(pending.promise);
	await act(() => vi.advanceTimersToNextTimerAsync());
	expect(read).toHaveBeenCalled();
	read.mockClear();

	act(() => root!.unmount());
	root = undefined;
	pending.resolve(detail() as never);
	await act(() => vi.advanceTimersByTimeAsync(5_000));
	expect(read).not.toHaveBeenCalled();
});

it("prevents another version history request while an older page loads", async () => {
	const olderPage =
		Promise.withResolvers<
			Awaited<ReturnType<typeof osApi.osWorkspaces.outputs.history>>
		>();
	const history = vi.mocked(osApi.osWorkspaces.outputs.history);
	history
		.mockResolvedValueOnce({
			revisions: [],
			pending: [],
			nextBeforeRevision: 2,
		})
		.mockReturnValueOnce(olderPage.promise);
	await mount();
	await click("Version history");
	await click("Load older versions");

	await click("Loading older versions…");
	expect(history).toHaveBeenCalledTimes(2);

	olderPage.resolve({ revisions: [], pending: [], nextBeforeRevision: 1 });
	await flush();
	expect(button("Load older versions").disabled).toBe(false);
});

it("shows a finished revision on a pushed notice, without a timer", async () => {
	const history = vi.mocked(osApi.osWorkspaces.outputs.history);
	const page = (cardIds: string[]) =>
		({
			revisions: [],
			pending: cardIds.map((cardId) => ({
				cardId,
				instruction: "Shorter",
				sourceRevision: 1,
			})),
			nextBeforeRevision: null,
		}) as never;
	history.mockResolvedValue(page([`factory:${outputId}:0`]));
	const uninstall = installLiveQueryUpdates(client);
	try {
		await mount();
		// The read after "connected" settles before the clock is controlled.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 700));
		});
		expect(host.textContent).toContain("Revising…");
		const reads = history.mock.calls.length;

		vi.useFakeTimers();
		await act(async () => vi.advanceTimersByTimeAsync(60_000));
		expect(history).toHaveBeenCalledTimes(reads);

		history.mockResolvedValue(page([]));
		revision = 2;
		notices.push("revisions");
		await act(async () => vi.advanceTimersByTimeAsync(3_000));
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expect(host.textContent).not.toContain("Revising…");
		expect(host.textContent).toContain("Version 2");
	} finally {
		uninstall();
	}
});

it("offers no re-score action when only a source without cards can replay", async () => {
	vi.mocked(osApi.userSettings.getContext).mockResolvedValue({
		authority: { permissions: ["tedis:update"] },
	} as never);
	const source = config.sources[0]!;
	const replayableSource = {
		...source,
		label: "Replayable",
		cardSheetPrefix: "Replayable cards",
		replay: {
			skillId: "practice-rewrite",
			tediId: "00000000-0000-4000-8000-000000000003",
			columns: { url: "URL", title: "Title", text: "Source" },
		},
	};
	await mount({ ...config, sources: [source, replayableSource] }, false);
	await key(host.querySelector('[aria-label="Card review"]')!, "w");
	await click("Inspect all cards");
	await click("Re-score cards…");

	const panel = host.querySelector('section[aria-label="Re-score cards"]');
	expect(panel).not.toBeNull();
	expect(panel?.textContent).not.toContain("Re-score these cards");
	await click("Back to all cards");
	expect(
		host.querySelector('section[aria-label="Inspect all cards"]'),
	).not.toBeNull();
});

describe("CardReviewApp decision saves", () => {
	it("retains the current card, unsent changes and feedback after a rejected save", async () => {
		vi.mocked(osApi.osWorkspaces.outputs.setSheetRange).mockRejectedValueOnce(
			new Error("Connection unavailable"),
		);
		await mount();
		await click("Ask for changes");
		await type(
			"What should change?",
			"Please keep Friday as the delivery date.",
		);
		await chooseMenuItem("Give feedback");
		await flush();
		await type("Optional feedback", "Keep the original facts.");
		await click("Useful");
		expect(heading(0)).not.toBeNull();
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"Connection unavailable",
		);
		expect(textarea("What should change?")?.value).toBe(
			"Please keep Friday as the delivery date.",
		);
		expect(textarea("Optional feedback")?.value).toBe(
			"Keep the original facts.",
		);
		expect(osApi.learningFeedback.recordInteraction).not.toHaveBeenCalled();
		await click("Useful");
		expect(heading(1)).not.toBeNull();
	});
	it("fences repeated decisions while a save is pending and advances only one card", async () => {
		const save = vi
			.mocked(osApi.osWorkspaces.outputs.setSheetRange)
			.getMockImplementation()!;
		const pending = Promise.withResolvers<void>();
		vi.mocked(osApi.osWorkspaces.outputs.setSheetRange).mockImplementationOnce(
			async (input) => {
				await pending.promise;
				return save(input);
			},
		);
		await mount();
		await key(heading(0)!, "y");
		await key(heading(0)!, "y");
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('[data-decision-intent="reject"]')!
				.click(),
		);
		expect(osApi.osWorkspaces.outputs.setSheetRange).toHaveBeenCalledTimes(1);
		expect(heading(0)).not.toBeNull();
		await act(async () => pending.resolve());
		await flush();
		expect(heading(1)).not.toBeNull();
	});
});
