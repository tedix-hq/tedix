/// <reference types="bun-types" />
import { afterAll, expect, mock, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "tedix-desktop-sign-in-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

mock.module("electron", () => ({
	app: { on: () => {}, getPath: () => folder },
	BrowserWindow: {},
	clipboard: {},
	dialog: {},
	ipcMain: { handle: () => {} },
	nativeImage: {},
	nativeTheme: {},
	net: {},
	Notification: {},
	powerMonitor: {},
	screen: {},
	session: {},
	shell: {},
	WebContentsView: {},
}));

const { readBrowserSignIn, writeBrowserSignIn } =
	await import("./desktop-sign-in");
const { appSignInFromStatus } = await import("./desktop-sign-in-state");

test("the sign-in file is owner-only even when it existed wider, and no temp file stays", () => {
	const file = join(folder, "browser-sign-in.json");
	writeFileSync(file, "{}", { mode: 0o644 });
	expect(statSync(file).mode & 0o777).toBe(0o644);
	const pending = { privateKey: {}, publicKey: "key", expires: 1 };
	writeBrowserSignIn(file, pending);
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect(readdirSync(folder)).toEqual(["browser-sign-in.json"]);
	expect(readBrowserSignIn(file)).toEqual(pending);
});

test.each(["null", "3", '"text"', '{"privateKey":'])(
	"a file holding %s is no sign-in waiting",
	(content) => {
		const file = join(folder, "malformed.json");
		writeFileSync(file, content);
		expect(readBrowserSignIn(file)).toBeUndefined();
	},
);

test("a session answer that is neither yes nor no keeps the last sign-in", () => {
	const signedIn = {
		state: "in" as const,
		name: "Ada",
		email: "ada@example.com",
		waiting: false,
	};
	for (const answer of [
		{ status: 503, authenticated: false },
		{ status: 200, authenticated: false, renewalRequired: true },
		{ status: 200 },
	])
		expect(appSignInFromStatus(signedIn, answer)).toEqual(signedIn);
	expect(
		appSignInFromStatus(signedIn, { status: 401, authenticated: false }),
	).toEqual({ ...signedIn, state: "out", name: "", email: "" });
});
