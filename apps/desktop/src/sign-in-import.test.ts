/** Every profile here is made by the test; no browser's own files are read. */
import { expect, test } from "bun:test";
import { createCipheriv, createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromiumKey, parseBinaryCookies } from "./sign-in-cookies";
import { type ImportHost, signInImport } from "./sign-in-import";
import { sensitive, siteOf } from "./sign-in-sites";

const later = 2_000_000_000;
const webkit = (seconds: number) => (seconds + 11_644_473_600) * 1_000_000;

function encrypt(host: string, value: string) {
	const cipher = createCipheriv(
		"aes-128-cbc",
		chromiumKey("test-secret"),
		Buffer.alloc(16, 0x20),
	);
	const bound = createHash("sha256").update(host).digest();
	return Buffer.concat([
		Buffer.from("v10"),
		cipher.update(Buffer.concat([bound, Buffer.from(value)])),
		cipher.final(),
	]);
}

function chromeHome() {
	const home = mkdtempSync(join(tmpdir(), "sign-in-test-"));
	const profile = join(
		home,
		"Library/Application Support/Google/Chrome/Default",
	);
	mkdirSync(profile, { recursive: true });
	const db = new DatabaseSync(join(profile, "Cookies"));
	db.exec(`create table meta(key text, value text);
		insert into meta values('version', '24');
		create table cookies(host_key text, name text, value text,
			encrypted_value blob, path text, expires_utc integer, is_secure integer,
			is_httponly integer, samesite integer, top_frame_site_key text)`);
	const add = db.prepare(
		"insert into cookies values(?, ?, '', ?, '/', ?, 1, 1, 1, ?)",
	);
	const row = (
		host: string,
		name: string,
		value: string,
		expires = later,
		apart = "",
	) => add.run(host, name, encrypt(host, value), webkit(expires), apart);
	row(".example.com", "session", "secret-one");
	row("app.example.com", "__Host-id", "secret-two");
	row(".example.com", "old", "secret-old", 1000);
	row(".example.com", "chip", "secret-apart", later, "https://other.test");
	row("mail.other.test", "session", "secret-mail");
	db.close();
	return home;
}

function host(home: string) {
	const jar: Electron.CookiesSetDetails[] = [];
	const keys: string[] = [];
	const value: ImportHost = {
		home,
		record: join(home, "imported.json"),
		readKey: async (service) => {
			keys.push(service);
			return "test-secret";
		},
		cookies: () => ({
			set: async (details) => void jar.push(details),
			get: async () =>
				jar.map(
					(one) =>
						({
							name: one.name,
							domain: one.domain ?? new URL(one.url).hostname,
							path: one.path,
							secure: one.secure,
						}) as Electron.Cookie,
				),
			remove: async (_url, name) =>
				void jar.splice(
					jar.findIndex((one) => one.name === name),
					1,
				),
			flushStore: async () => {},
		}),
	};
	return { value, jar, keys };
}

const choice = { source: "chrome", profile: "." };

test("brings only the picked site, without keeping values, and removes it", async () => {
	const home = chromeHome();
	try {
		const made = host(home);
		const importer = signInImport(made.value);
		const [browser] = importer.browsers();
		expect(browser).toMatchObject({ id: "chrome", keychain: true });
		const picked = { ...choice, profile: browser!.profiles[0]!.directory };

		const listed = importer.sites(picked);
		expect(listed).toEqual({
			sites: [
				{ site: "example.com", cookies: 4, sensitive: undefined },
				{ site: "other.test", cookies: 1, sensitive: "mail" },
			],
		});
		// Counting asks the Keychain nothing.
		expect(made.keys).toEqual([]);

		const result = await importer.bring(picked, ["example.com"]);
		expect(result).toEqual({
			sites: [
				{
					site: "example.com",
					brought: 2,
					ending: 0,
					missed: { expired: 1, apart: 1 },
				},
			],
		});
		expect(JSON.stringify(result)).not.toContain("secret");
		expect(made.jar.map((one) => [one.name, one.value, one.domain])).toEqual([
			["session", "secret-one", ".example.com"],
			// A host-only cookie keeps no domain, or Electron would widen it.
			["__Host-id", "secret-two", undefined],
		]);
		expect(readFileSync(made.value.record, "utf8")).toBe('["example.com"]');

		expect(await importer.remove()).toBe(1);
		expect(made.jar).toEqual([]);
		expect(importer.imported()).toEqual([]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a refused Keychain brings nothing, and a path is never taken from the window", async () => {
	const home = chromeHome();
	try {
		const made = host(home);
		made.value.readKey = async () => {
			throw new Error("denied");
		};
		const importer = signInImport(made.value);
		const picked = {
			source: "chrome",
			profile: importer.browsers()[0]!.profiles[0]!.directory,
		};
		expect(await importer.bring(picked, ["example.com"])).toEqual({
			failure: "keychain-denied",
		});
		expect(made.jar).toEqual([]);
		writeFileSync(join(home, "Cookies"), "");
		expect(importer.sites({ source: "chrome", profile: home })).toEqual({
			failure: "unreadable",
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("banks, mail and password managers are set apart, by whole site", () => {
	expect(siteOf(".login.example.co.uk")).toBe("example.co.uk");
	expect(siteOf("someone.github.io")).toBe("someone.github.io");
	expect(sensitive("google.com")).toBe("mail");
	expect(sensitive("nordea.fi")).toBe("bank");
	expect(sensitive("bitwarden.com")).toBe("passwords");
	expect(sensitive("example.org", ["webmail.example.org"])).toBe("mail");
	expect(sensitive("github.com")).toBeUndefined();
});

test("reads Safari's file and refuses a record that leaves its page", () => {
	const text = ["site.test", "id", "/", "v"].map((one) => `${one}\0`);
	const record = Buffer.alloc(56 + text.join("").length);
	record.writeUInt32LE(record.length, 0);
	record.writeUInt32LE(1, 8);
	let at = 56;
	text.forEach((one, index) => {
		record.writeUInt32LE(at, 16 + index * 4);
		at += record.write(one, at);
	});
	record.writeDoubleLE(1_000_000_000, 40);
	const page = Buffer.alloc(16);
	page.writeUInt32LE(1, 4);
	page.writeUInt32LE(16, 8);
	const body = Buffer.concat([page, record]);
	const header = Buffer.alloc(12);
	header.write("cook");
	header.writeUInt32BE(1, 4);
	header.writeUInt32BE(body.length, 8);
	const file = Buffer.concat([header, body]);
	expect(parseBinaryCookies(file)).toEqual([
		expect.objectContaining({
			host: "site.test",
			name: "id",
			value: "v",
			secure: true,
			expires: 1_978_307_200,
		}),
	]);
	file.writeUInt32LE(9_999, 12 + 16);
	expect(() => parseBinaryCookies(file)).toThrow();
});
