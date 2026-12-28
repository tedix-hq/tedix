/// <reference types="bun-types" />
import { afterAll, expect, mock, test } from "bun:test";
import {
	chmodSync,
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
const {
	appSignInFromStatus,
	createEmailSignIns,
	isSignInFinish,
	signInFinishPage,
} = await import("./desktop-sign-in-state");

test("an emailed link finishes only a form this app opened, in time and once", () => {
	let time = 0;
	const signIns = createEmailSignIns(() => time);
	const form = "https://os.tedix.dev/login?intent=asked";
	const link = `${form}&descope-login-flow=x&t=one`;
	expect(signIns.accept(link)).toBe("not asked for");
	signIns.opened(form);
	for (const other of [
		"https://os.tedix.dev/login?intent=other&t=one",
		"https://os.tedix.dev/login?t=one",
		"https://docs.tedix.dev/login?intent=asked&t=one",
		"https://os.tedix.dev/chat?intent=asked&t=one",
		`${link}&intent=other`,
		`${link}#desktop-sign-in=token`,
	])
		expect(signIns.accept(other)).toBe("not asked for");
	expect(signIns.accept(link)).toBe("accepted");
	expect(signIns.accept(link)).toBe("used");
	// Asking again on the same form sends a new link.
	expect(signIns.accept(`${form}&t=two`)).toBe("accepted");
	time = 10 * 60_000 + 1;
	expect(signIns.accept(`${form}&t=three`)).toBe("expired");
});

test("the finish step names the form the app opened, and pages cannot open it", () => {
	const finish = signInFinishPage(
		"https://os.tedix.dev/login?intent=asked",
		"token",
		1,
	);
	expect(finish).toBe(
		"https://os.tedix.dev/login?intent=asked&attempt=1#desktop-sign-in=token",
	);
	expect(isSignInFinish(finish!)).toBe(true);
	expect(isSignInFinish("https://os.tedix.dev/login?intent=asked")).toBe(false);
	expect(
		signInFinishPage("https://os.tedix.dev/chat", "token", 1),
	).toBeUndefined();
});

test("the sign-in file is owner-only even when it existed wider, and no temp file stays", () => {
	const file = join(folder, "browser-sign-in.json");
	writeFileSync(file, "{}");
	chmodSync(file, 0o644);
	const pending = { privateKey: {}, publicKey: "key", expires: 1 };
	writeBrowserSignIn(file, pending);
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect(readdirSync(folder)).toEqual(["browser-sign-in.json"]);
	expect(readBrowserSignIn(file)).toEqual(pending);
});

test.each(["null", '"text"', '{"privateKey":'])(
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
