import { describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getCurrentWorkspace,
	listWorkspaces,
	readWorkspaceCredentials,
	removeWorkspace,
	setCurrentWorkspace,
	type WorkspaceCredential,
	writeWorkspaceCredentials,
} from "./credential-store";

const credential = (loginId: string): WorkspaceCredential => ({
	loginId,

	oauthTokens: {
		token_type: "Bearer",
		access_token: "session",
		refresh_token: "refresh",
	},
	accessTokenExpiresAtSeconds: 1,
	mcpUrl: `https://${loginId}-unified.mcp.tedix.dev/mcp`,
});

function configDir(): string {
	return mkdtempSync(join(tmpdir(), "tedix-credentials-"));
}

describe("credential store", () => {
	test("round-trips independent workspace credentials with hardened permissions", () => {
		const dir = configDir();
		writeWorkspaceCredentials("a", credential("a"), { configDir: dir });
		writeWorkspaceCredentials("b", credential("b"), { configDir: dir });
		expect(readWorkspaceCredentials("a", { configDir: dir })).toEqual(
			credential("a"),
		);
		expect(readWorkspaceCredentials("b", { configDir: dir })).toEqual(
			credential("b"),
		);
		expect(statSync(join(dir, "credentials.json")).mode & 0o777).toBe(0o600);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
	});

	test("refuses an invalid credential and leaves the file unchanged", () => {
		const dir = configDir();
		writeWorkspaceCredentials("a", credential("a"), { configDir: dir });
		const before = readFileSync(join(dir, "credentials.json"), "utf8");
		const invalid = {
			...credential("a"),
			oauthTokens: { token_type: "Bearer" },
		} as unknown as WorkspaceCredential;
		expect(() =>
			writeWorkspaceCredentials("a", invalid, { configDir: dir }),
		).toThrow('refusing to save workspace "a"');
		expect(readFileSync(join(dir, "credentials.json"), "utf8")).toBe(before);
	});

	test("parallel processes retain all updates while readers see complete JSON", async () => {
		const dir = configDir();
		writeWorkspaceCredentials("selected", credential("selected"), {
			configDir: dir,
		});
		setCurrentWorkspace("selected", { configDir: dir });
		const modulePath = new URL("./credential-store.ts", import.meta.url)
			.pathname;
		const children = Array.from({ length: 4 }, (_, processIndex) =>
			Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { writeWorkspaceCredentials, removeWorkspace } from ${JSON.stringify(modulePath)}; const opts = { configDir: ${JSON.stringify(dir)} }; for (let i=0; i<30; i++) { writeWorkspaceCredentials("${processIndex}-"+i, ${JSON.stringify(credential("writer"))}, opts); writeWorkspaceCredentials("temporary-${processIndex}", ${JSON.stringify(credential("temporary"))}, opts); removeWorkspace("temporary-${processIndex}", opts); }`,
				],
				{ stdout: "pipe", stderr: "pipe" },
			),
		);
		let done = false;
		const exited = Promise.all(children.map((child) => child.exited)).then(
			(result) => {
				done = true;
				return result;
			},
		);
		let reads = 0;
		while (!done) {
			expect(
				JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8")).version,
			).toBe(2);
			reads++;
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(await exited).toEqual([0, 0, 0, 0]);
		expect(reads).toBeGreaterThan(0);
		expect(listWorkspaces({ configDir: dir })).toHaveLength(121);
		expect(getCurrentWorkspace({ configDir: dir })).toBe("selected");
		// Four processes making 90 locked writes each can exceed the default 5s
		// on a two-core hosted runner.
	}, 30_000);

	test("conditional renewal cannot resurrect logout or overwrite a newer login", () => {
		const dir = configDir();
		const opts = { configDir: dir };
		const original = credential("original");
		writeWorkspaceCredentials("tedix", original, opts);
		removeWorkspace("tedix", opts);
		expect(() =>
			writeWorkspaceCredentials(
				"tedix",
				{
					...original,
					oauthTokens: {
						...original.oauthTokens,
						token_type: "Bearer",
						access_token: "renewed",
					},
				},
				opts,
				original,
			),
		).toThrow("Credentials changed");
		expect(readWorkspaceCredentials("tedix", opts)).toBeNull();
		const newer = {
			...original,
			oauthTokens: {
				...original.oauthTokens,
				token_type: "Bearer",
				access_token: "new-login",
				refresh_token: "new-refresh",
			},
		};
		writeWorkspaceCredentials("tedix", newer, opts);
		expect(() =>
			writeWorkspaceCredentials(
				"tedix",
				{
					...original,
					oauthTokens: {
						...original.oauthTokens,
						token_type: "Bearer",
						access_token: "renewed",
					},
				},
				opts,
				original,
			),
		).toThrow("Credentials changed");
		expect(readWorkspaceCredentials("tedix", opts)).toEqual(newer);
		writeWorkspaceCredentials(
			"tedix",
			{
				...newer,
				oauthTokens: {
					...newer.oauthTokens,
					token_type: "Bearer",
					access_token: "renewed-current",
				},
			},
			opts,
			newer,
		);
		expect(
			readWorkspaceCredentials("tedix", opts)?.oauthTokens?.access_token,
		).toBe("renewed-current");
	});

	test("saving over an unreadable or newer file keeps its bytes in a backup", () => {
		for (const original of [
			"{ not json",
			JSON.stringify({ version: 3, workspaces: { other: { id: "x" } } }),
		]) {
			const dir = configDir();
			const opts = { configDir: dir };
			const path = join(dir, "credentials.json");
			writeFileSync(path, original, { mode: 0o600 });
			// Writes that change nothing leave the file in place.
			removeWorkspace("absent", opts);
			expect(() => setCurrentWorkspace("absent", opts)).toThrow();
			expect(readFileSync(path, "utf8")).toBe(original);

			writeWorkspaceCredentials("tedix", credential("tedix"), opts);
			const backups = readdirSync(dir).filter((name) =>
				name.startsWith("credentials.json.unreadable-"),
			);
			expect(backups).toHaveLength(1);
			expect(readFileSync(join(dir, backups[0] ?? ""), "utf8")).toBe(original);
			expect(listWorkspaces(opts).map((w) => w.name)).toEqual(["tedix"]);
		}
	});
});
