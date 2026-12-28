import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserPermissions, rememberable } from "./browser-permissions";

test("saved access survives restart only for the same person, organization, tedi and exact site", () => {
	const dir = mkdtempSync(join(tmpdir(), "browser-grants-"));
	try {
		const file = () => join(dir, "sites.json");
		const site = "https://docs.example";
		const chat = {
			chat: "a".repeat(64),
			organization: "first",
			workspaceId: "first-workspace",
			sharedOnly: true as const,
			tedi: { id: "iris", name: "Iris" },
		};
		const id = new BrowserPermissions(file).save("alice", chat, site);
		const reopened = new BrowserPermissions(file);
		expect(
			reopened.find("alice", { ...chat, workspaceId: "other" }, site),
		).toBeUndefined();
		expect(
			reopened.find("alice", { ...chat, sharedOnly: undefined }, site),
		).toBeUndefined();
		expect(
			reopened.find("alice", { ...chat, chat: "b".repeat(64) }, site),
		).toBe(id);
		expect(
			reopened.find("alice", { ...chat, organization: "second" }, site),
		).toBeUndefined();
		expect(
			reopened.find(
				"alice",
				{ ...chat, tedi: { id: "other", name: "Iris" } },
				site,
			),
		).toBeUndefined();
		expect(reopened.find("bob", chat, site)).toBeUndefined();
		for (const other of [
			"https://sub.docs.example",
			"https://docs.example:444",
			"https://docs.example.evil",
		])
			expect(reopened.find("alice", chat, other)).toBeUndefined();
		reopened.remove("bob", id);
		expect(reopened.find("alice", chat, site)).toBe(id);
		for (const host of [
			"secure.chase.com",
			"mail.google.com",
			"vault.bitwarden.com",
			"bank.example",
			"paypal.com.",
		])
			expect(rememberable("https://" + host)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a permission saved for reading only never widens and goes once its site is shared", () => {
	const dir = mkdtempSync(join(tmpdir(), "browser-grants-"));
	try {
		const path = join(dir, "sites.json");
		const site = "https://docs.example";
		const chat = {
			chat: "a".repeat(64),
			organization: "first",
			tedi: { id: "iris", name: "Iris" },
		};
		const old = {
			person: "alice",
			organization: "first",
			tedi: "iris",
			name: "Iris",
		};
		writeFileSync(
			path,
			JSON.stringify([
				{ ...old, id: "docs", origin: site },
				{ ...old, id: "wiki", origin: "https://wiki.example" },
			]),
		);
		const permissions = new BrowserPermissions(() => path);
		expect(permissions.find("alice", chat, site)).toBeUndefined();
		expect(permissions.list("alice")).toEqual([]);
		expect(permissions.dropReadingOnly("alice", chat, site)).toBe(true);
		expect(permissions.dropReadingOnly("alice", chat, site)).toBe(false);
		expect(
			JSON.parse(readFileSync(path, "utf8")).map(
				(row: { id: string }) => row.id,
			),
		).toEqual(["wiki"]);
		const id = permissions.save("alice", chat, site);
		expect(permissions.find("alice", chat, site)).toBe(id);
		expect(permissions.dropReadingOnly("alice", chat, site)).toBe(false);
		expect(permissions.list("alice")).toEqual([
			{ id, name: "Iris", origin: site, covers: "actions" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
