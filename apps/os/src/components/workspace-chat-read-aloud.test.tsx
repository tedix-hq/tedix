import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { alignSpokenWords } from "@/lib/read-aloud-follow";
import { speakablePieces } from "@/lib/read-aloud-text";
import { ReadAloudBar, ReadAloudButton } from "./workspace-chat-read-aloud";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class Utterance {
	voice: unknown = null;
	lang = "";
	rate = 1;
	onboundary: ((event: { name: string; charIndex: number }) => void) | null =
		null;
	onend: (() => void) | null = null;
	onerror: (() => void) | null = null;
	constructor(readonly text: string) {}
}

const network = { name: "Network", lang: "en-US", localService: false };
const device = { name: "Device", lang: "en-US", localService: true };
let spoken: Utterance[];
let cancels: number;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	spoken = [];
	cancels = 0;
	vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
	vi.stubGlobal("speechSynthesis", {
		getVoices: () => [{ ...network, default: true }, device],
		speak: (utterance: Utterance) => spoken.push(utterance),
		cancel: () => {
			cancels += 1;
		},
		addEventListener: () => {},
		removeEventListener: () => {},
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

function show(replyIds: string[]) {
	act(() =>
		root.render(
			<>
				<ReadAloudButton
					id="reply"
					text="The first sentence. The second one."
				/>
				<ReadAloudBar replyIds={replyIds} />
			</>,
		),
	);
}

const press = (label: string) =>
	act(() =>
		host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.click(),
	);

describe("read aloud", () => {
	it("leaves code blocks out", () => {
		expect(
			speakablePieces(
				"# Plan\n\nRun `bun test` first.\n\n```sh\nrm -rf x\n```\n\n- Then ship",
			),
		).toEqual(["Plan", "Run bun test first.", "Then ship"]);
	});

	it("finds each spoken word in the shown reply, past text only one side has", () => {
		const shown =
			"Plan\nRun bun test first (see https://a.dev/x).\nCopy\nThen, ship the plan.";
		const words = alignSpokenWords(
			speakablePieces(
				"# Plan\n\nRun `bun test` first (see https://a.dev/x).\n\nThen, ship **the plan**.",
			),
			shown,
		);
		expect(
			words.map(({ shown: at }) => at && shown.slice(at.from, at.to)),
		).toEqual(
			"Plan Run bun test first see - Then ship the plan"
				.split(" ")
				.map((word) => (word === "-" ? null : word)),
		);
		expect(words.at(-1)?.shown?.from).toBe(shown.lastIndexOf("plan"));
	});

	it("uses a device voice, resumes at the word it paused on, and stops on leaving", () => {
		show(["reply"]);
		press("Read aloud");
		expect(spoken.at(-1)?.voice).toBe(device);

		act(() => spoken.at(-1)?.onboundary?.({ name: "word", charIndex: 4 }));
		press("Pause reading");
		press("Resume reading");
		expect(spoken.at(-1)?.text).toBe("first sentence.");

		act(() => spoken.at(-1)?.onend?.());
		expect(spoken.at(-1)?.text).toBe("The second one.");

		const before = cancels;
		show([]);
		expect(cancels).toBeGreaterThan(before);
		expect(host.querySelector('[role="toolbar"]')).toBeNull();
	});
});
