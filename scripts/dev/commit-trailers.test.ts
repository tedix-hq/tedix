import { expect, test } from "bun:test";
import { trailerFindings } from "../oss/secret-scan";
import { joinTrailerParagraphs } from "./commit-trailers";

const WORK = "Work-Item: 5c20c5a6-c069-48d7-84cd-59a245ba7aea";
const SESSION = "Agent-Session: opencode:28e3f3d3-3b5e-4ee5-9b72-d7a51b7406d8";

test("joining never hides what the scan refuses", () => {
	// Two Work-Item trailers (lane commit 502f36e0) and an invented session id
	// (433df419) still fail after the paragraphs are joined.
	const duplicate = `test(os): stabilize approval popover menu\n\nWork-Item: 8b2d675c-116f-4f49-983b-1e6cab4d0170\n\nWork-Item: 47b29112-6649-4417-b6f1-086fa7cbe595\n\n${SESSION}\n`;
	expect(trailerFindings(joinTrailerParagraphs(duplicate))).toEqual([4]);
	const invented = `fix(os): support keyboard slide resizing\n\n${WORK}\n\nAgent-Session: opencode:lane-opencode-n9-os-make-slide-resize-control-497a0610931a\n`;
	expect(trailerFindings(joinTrailerParagraphs(invented))).toEqual([4]);
});
