/// <reference types="bun-types" />
import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";

let approve: () => void;
const unregister = mock(() => {});
const apply = mock((_display: string, _input: unknown) => {});

mock.module("electron", () => ({
	globalShortcut: {
		register: (_key: string, callback: () => void) => {
			approve = callback;
			return true;
		},
		unregister,
	},
	screen: {
		getAllDisplays: () => [
			{ id: 4, bounds: { x: 0, y: 0, width: 1000, height: 800 } },
		],
	},
}));
mock.module("node:child_process", () => ({
	execFile: (
		_file: string,
		[verb, display]: string[],
		_options: unknown,
		callback: (error: null, output: string) => void,
	) => ({
		stdin: {
			on: () => {},
			end: (data?: string) => {
				if (verb === "target")
					callback(
						null,
						JSON.stringify({ pid: 123, window: 456, name: "TextEdit" }),
					);
				if (verb === "apply") {
					apply(display!, JSON.parse(data!));
					callback(null, "Applied");
				}
			},
		},
	}),
}));

const { createMacVoiceReview } = await import("./mac-voice-review");

function setup() {
	apply.mockClear();
	unregister.mockClear();
	const window = Object.assign(new EventEmitter(), {
		getBounds: () => ({ x: 0, y: 0, width: 440, height: 300 }),
	});
	const controls = createMacVoiceReview(
		window as unknown as BrowserWindow,
		"/preview/input",
		() => "4",
		() => true,
	);
	return { ...controls, close: () => window.emit("closed") };
}

const textAction = { name: "type_text", arguments: '{"text":"Hello"}' };

test("one physical approval dispatches the exact action to the sampled window", async () => {
	const review = setup();
	const revision = review.invalidate();
	expect(await review.target(revision)).toEqual({ appName: "TextEdit" });
	const result = review.review({ ...textAction, revision });
	expect(apply).not.toHaveBeenCalled();
	approve();
	approve();
	expect(await result).toBe("Applied");
	expect(apply).toHaveBeenCalledTimes(1);
	expect(apply).toHaveBeenCalledWith("4", {
		name: "type_text",
		text: "Hello",
		pid: 123,
		window: 456,
	});
	expect(review.review({ ...textAction, revision })).toBe(
		"Action interrupted.",
	);
	expect(await review.target(revision)).toBeUndefined();
	review.close();
});

test("mute and close clear approvals and stale revisions cannot stage new actions", async () => {
	const review = setup();
	const revision = review.invalidate();
	await review.target(revision);
	const proposed = review.review({ ...textAction, revision });
	const mutedRevision = review.invalidate(true);
	approve();
	expect(await proposed).toBe("Action interrupted.");
	expect(await review.target(mutedRevision)).toBeUndefined();

	const next = review.invalidate(false);
	expect(await review.target(revision)).toBeUndefined();
	await review.target(next);
	const nextProposal = review.review({ ...textAction, revision: next });
	review.close();
	approve();
	expect(await nextProposal).toBe("Action interrupted.");
	expect(apply).not.toHaveBeenCalled();
	expect(unregister).toHaveBeenCalledTimes(1);
});

test("display actions cannot click their own approval toolbar or fall outside the selected display", async () => {
	const review = setup();
	let revision = review.invalidate();
	await review.target(revision);
	expect(
		review.review({
			name: "click",
			arguments: '{"x":20,"y":20,"button":"left"}',
			revision,
		}),
	).toBe("That point is on the voice toolbar.");
	revision = review.invalidate();
	await review.target(revision);
	expect(
		review.review({
			name: "click",
			arguments: '{"x":1000,"y":20,"button":"left"}',
			revision,
		}),
	).toBe("That action is invalid or its display image expired.");
	expect(apply).not.toHaveBeenCalled();
	review.close();
});
