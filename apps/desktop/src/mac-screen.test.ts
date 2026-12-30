import { expect, test } from "bun:test";
import { hideable, readPictures, savedHidden } from "./mac-screen";

test("offers every app, and single windows only where there are several", () => {
	const mail = { app: "Mail", bundle: "com.apple.mail" };
	const notes = { app: "Notes", bundle: "com.apple.Notes" };
	expect([
		...hideable([
			{ window: 1, title: "Inbox", ...mail },
			{ window: 2, title: "Draft", ...mail },
			{ window: 3, title: "Ideas", ...notes },
		]),
	]).toEqual([
		["app:com.apple.mail", "Mail"],
		["app:com.apple.Notes", "Notes"],
		["window:1", "Inbox · Mail"],
		["window:2", "Draft · Mail"],
	]);
	// A window number means another window after a restart.
	expect([
		...savedHidden([["window:1", "Inbox"], ["app:com.apple.mail", "Mail"], 7]),
	]).toEqual([["app:com.apple.mail", "Mail"]]);
});

test("puts pictures together from any pieces", () => {
	const seen: number[][] = [];
	const read = readPictures((picture) => seen.push([...picture]));
	for (const byte of [0, 0, 0, 2, 8, 9, 0, 0, 0, 0, 0, 0, 0, 1, 5])
		read(Buffer.from([byte]));
	expect(seen).toEqual([[8, 9], [], [5]]);
});
