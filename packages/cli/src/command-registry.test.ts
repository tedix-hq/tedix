import { describe, expect, test } from "bun:test";
import {
	commandInventory,
	commandMap,
	findTopLevelCommand,
	machineHelp,
	rootHelp,
	topLevelHelp,
	TOP_LEVEL_COMMANDS,
} from "./command-registry";
import { COMMANDS } from "./commands";
import { completionScript } from "./completion";
import { workVerbNames } from "./work";

describe("top-level command registry", () => {
	test("resolves the start alias", () => {
		expect(findTopLevelCommand("start")?.name).toBe("chat");
	});

	test("unifies top-level and direct Home commands without alias rows", () => {
		const shell = commandInventory().filter((row) => !row.interactiveOnly);
		expect(shell).toHaveLength(TOP_LEVEL_COMMANDS.length + COMMANDS.length);
		expect(new Set(shell.map((row) => row.name)).size).toBe(shell.length);
		expect(shell.some((row) => row.name === "run")).toBe(true);
		expect(shell.some((row) => row.name === "help")).toBe(true);
		expect(shell.some((row) => row.name === "ask")).toBe(false);
		expect(shell.find((row) => row.name === "chat")?.aliases).toContain("ask");
	});

	test("keeps same-named interactive overrides as distinct records", () => {
		const inventory = commandInventory();
		const shellRuns = inventory.find(
			(row) => row.name === "runs" && !row.interactiveOnly,
		);
		const interactiveRuns = inventory.find(
			(row) => row.name === "runs" && row.interactiveOnly,
		);
		expect(shellRuns?.invocation).toBe("tedix runs [conversationId]");
		expect(shellRuns?.availability).toEqual(["shell"]);
		expect(interactiveRuns?.invocation).toBe("/runs [prefix]");
		expect(interactiveRuns?.availability).toEqual(["interactive"]);
		expect(commandMap()).toContain(
			"Interactive-only slash commands (may override a same-named shell verb)",
		);
	});

	test("resolves aliases and exposes machine-readable command metadata", () => {
		const all = machineHelp();
		expect(all.cliVersion).toMatch(/^\d+\.\d+\.\d+/);
		expect(all.query.command).toBeNull();
		expect(all.dynamicAuthority.discovery).toContain("discover.search");

		const ask = machineHelp("ask");
		expect(ask.query.command).toBe("chat");
		expect(ask.commands).toHaveLength(1);
		expect(ask.commands[0]?.name).toBe("chat");
		expect(ask.commands[0]?.exitCodes.map(({ code }) => code)).toEqual([
			0, 1, 2, 3,
		]);
		expect(() => machineHelp("missing-command")).toThrow("Unknown help topic");
		expect(machineHelp("rollback").commands[0]).toMatchObject({
			invocation: "tedix rollback",
			mutability: "write",
			name: "rollback",
		});
		expect(machineHelp("update").commands[0]?.mutability).toBe("mixed");
		expect(
			all.commands.find((row) => row.name === "help" && row.interactiveOnly)
				?.mutability,
		).toBe("read");
	});

	test("machine help distinguishes JSON and NDJSON output", () => {
		expect(machineHelp("threads").commands[0]?.invocations).toEqual([
			"tedix threads list",
			"tedix threads show <name>",
			"tedix threads rm <name>",
			"tedix threads rename <old> <new> [--force]",
		]);
		expect(machineHelp("threads").commands[0]?.output).toEqual([
			"human",
			"json",
		]);
		expect(machineHelp("channel").commands[0]?.output).toEqual(["ndjson"]);
	});

	test("provides focused generic help for every shell command", () => {
		for (const command of commandInventory().filter(
			(row) => !row.interactiveOnly && !findTopLevelCommand(row.name)?.help,
		)) {
			const help = topLevelHelp(command.name);
			expect(help).toContain(command.name);
			expect(help.length).toBeLessThan(5_000);
		}
	});
});

test("machine help explains targets and consent while reusing authored syntax", () => {
	const help = machineHelp();
	expect(help.targeting.organizationEnvironment).toBe("TEDIX_ORGANIZATION");
	expect(help.targeting.precedence).toContain("overrides");
	expect(help.permissions.availableConnectScopes).toContain(
		"connections.execute",
	);
	expect(help.permissions.availableConnectScopes).not.toContain(
		"platform:admin",
	);
	expect(machineHelp("code").commands[0]?.targeting).toBe(
		"aggregate-or-organization",
	);
	expect(machineHelp("orgs").commands[0]?.targeting).toBe("account");
	expect(machineHelp("work").commands[0]?.targeting).toBe("organization");
	expect(machineHelp("tedi").commands[0]?.targeting).toBe("worker");
	expect(machineHelp("skill").commands[0]?.invocations).toContain(
		"tedix skill list [--limit <n>]",
	);
	expect(machineHelp("setup").commands[0]?.usage).toContain(
		"--organization <selected ID>",
	);
	expect(rootHelp()).toContain("TEDIX_ORGANIZATION");
});

test("shell completion lists every registered command, alias, summary and verb", () => {
	const shell = commandInventory().filter((row) => !row.interactiveOnly);
	for (const kind of ["bash", "zsh", "fish"]) {
		const script = completionScript(kind);
		for (const row of shell) {
			for (const name of [row.name, ...row.aliases]) {
				expect(script).toMatch(new RegExp(`[\\s'(|]${name}[\\s:|)]`));
			}
			expect(script).toContain(row.summary.split("'")[0] ?? "");
		}
		for (const verb of [
			...workVerbNames(),
			"install",
			"runners",
			"find",
			"rm",
			"rename",
		]) {
			expect(script).toContain(` ${verb}`);
		}
		expect(script).toMatch(/--workspace|-l workspace/);
	}
	expect(() => completionScript("powershell")).toThrow("tedix completion");
});
