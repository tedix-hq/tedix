import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
			tedi: { id: "iris", name: "Iris" },
		};
		const id = new BrowserPermissions(file).save("alice", chat, site);
		const reopened = new BrowserPermissions(file);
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
