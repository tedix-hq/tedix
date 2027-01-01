import { expect, test } from "vite-plus/test";
import {
	createCommands,
	pageCommands,
} from "@/components/os-command-palette-commands";
import { rankCommands } from "@/components/os-command-palette-search";
import {
	matchAppStarters,
	withBuiltinAppStarters,
} from "@/components/use-app-starter-catalog";
import { COMMAND_ALIASES } from "./search-aliases";

// A renamed or removed entry would silently take its feature's words with it.
test("everyday English and German words reach the entry for a feature", () => {
	const opened = new Map<string, string>();
	const pages = pageCommands(
		(path) => opened.set("last", path),
		"/",
		true,
	).concat(createCommands(() => {}));
	const ids = new Set(pages.map(({ id }) => id));
	expect(Object.keys(COMMAND_ALIASES).filter((id) => !ids.has(id))).toEqual([]);
	for (const [word, id] of [
		["pin", "page-chat"],
		["anheften", "page-chat"],
		["urlaub", "page-account-settings"],
		["dunkel", "page-account-settings"],
		["foto", "create-task"],
		["öffentliche links", "page-outputs"],
		["guthaben", "page-compute"],
	])
		expect(rankCommands(pages, word!).map((c) => c.id)).toContain(id);
	const apps = withBuiltinAppStarters([]);
	for (const [word, app] of [
		["book room", "Bookings"],
		["raum buchen", "Bookings"],
		["abstimmung", "Team vote"],
		["formular", "Request form"],
	])
		expect(matchAppStarters(apps, word!).map((a) => a.appName)).toContain(app);
});

test("no two page entries open the same place", () => {
	const paths: string[] = [];
	for (const command of pageCommands((path) => paths.push(path), "/", true))
		command.run();
	expect(paths.length).toBe(new Set(paths).size);
});
