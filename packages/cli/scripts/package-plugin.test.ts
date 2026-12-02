import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_BYTES } from "../src/hooks/prompt-context";
import { pluginRepoFiles } from "./build-plugin-repo";
import { devinHooksSchema } from "./devin-hooks";
import { syncPluginManifests } from "./sync-plugin-manifests";
import {
	build,
	HOOK_GUARD,
	hookName as commandHook,
	MIN_CLI,
	packageFiles,
	ROOT,
} from "./package-plugin";

const decode = (files: Map<string, Uint8Array>, name: string) =>
	JSON.parse(new TextDecoder().decode(files.get(name)!));

test("Devin shares skills and declares its native MCP and fail-open hooks", () => {
	const manifest = JSON.parse(
		readFileSync(join(ROOT, ".devin-plugin/plugin.json"), "utf8"),
	);
	const canonical = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
	expect(manifest.name).toBe(canonical.name);
	expect(manifest.version).toBe(canonical.version);
	expect(manifest.skills).toBe("skills");
	const listing = JSON.parse(readFileSync(join(ROOT, "listing.json"), "utf8"));
	expect(manifest.displayName).toBe(listing.displayName);
	expect(manifest.shortDescription).toBe(listing.shortDescription);
	expect(existsSync(join(ROOT, manifest.logo))).toBe(true);
	expect(manifest.mcpServers).toEqual({
		tedix: {
			url: "https://connect.mcp.tedix.dev/mcp",
			transport: "http",
			oauthClientId: "https://os.tedix.dev/.well-known/oauth-client/devin.json",
		},
	});
	const hooks = JSON.parse(readFileSync(join(ROOT, "hooks.json"), "utf8"));
	devinHooksSchema.parse(hooks);
	const commands = handlers(hooks).map((handler) => handler.command as string);
	expect(commands).toHaveLength(6);
	for (const name of [
		"session-start",
		"prompt-context",
		"capture-reply",
		"capture-stop",
		"status",
		"devin-permission",
	])
		expect(
			commands.some((command) =>
				command.includes(` hooks ${name} --host devin --plugin`),
			),
		).toBe(true);
	withDirectory((directory) => {
		const stub = join(directory, "tedix");
		writeFileSync(stub, "#!/bin/sh\nexit 1\n");
		chmodSync(stub, 0o700);
		for (const command of commands) {
			expect(command).toStartWith(HOOK_GUARD);
			expect(command).toEndWith(" # tedix-managed-devin-hook");
			for (const path of ["/missing-tedix-cli", directory]) {
				const result = spawnSync("/bin/sh", ["-c", command], {
					env: { PATH: path },
					encoding: "utf8",
				});
				expect(result.status).toBe(0);
				expect(result.stdout).toBe("");
				expect(result.stderr).toBe("");
			}
		}
	});
});
const EVENTS = new Set([
	"PreToolUse",
	"SessionStart",
	"UserPromptSubmit",
	"Stop",
	"StopFailure",
	"PermissionRequest",
	"Notification",
	"PostToolUse",
	"SessionEnd",
]);

/** The hook name after the missing-CLI guard, or undefined for another command. */
const hookName = (handler: any): string | undefined =>
	commandHook(handler.command);

function handlers(hooks: Record<string, any[]>): any[] {
	return Object.values(hooks).flatMap((definitions) =>
		definitions.flatMap((definition) => definition.hooks),
	);
}

/** Entry names from a stored ZIP's central directory. */
function zipNames(archive: Buffer): string[] {
	const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	let offset = archive.readUInt32LE(end + 16);
	const names: string[] = [];
	for (let i = 0; i < archive.readUInt16LE(end + 10); i++) {
		const length = archive.readUInt16LE(offset + 28);
		names.push(
			archive.subarray(offset + 46, offset + 46 + length).toString("utf8"),
		);
		offset +=
			46 +
			length +
			archive.readUInt16LE(offset + 30) +
			archive.readUInt16LE(offset + 32);
	}
	return names;
}

function withDirectory(run: (directory: string) => void): void {
	const directory = mkdtempSync(join(tmpdir(), "tedix-plugin-"));
	try {
		run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("plugin packager", () => {
	test("checked-in host manifests match the canonical release", () => {
		expect(() => syncPluginManifests(ROOT, true)).not.toThrow();
	});

	test("native packages use the canonical version even when a host manifest drifts", () =>
		withDirectory((directory) => {
			cpSync(ROOT, directory, { recursive: true });
			const path = join(directory, "plugin.json");
			const canonical = JSON.parse(readFileSync(path, "utf8"));
			canonical.version = "9.8.7";
			writeFileSync(path, JSON.stringify(canonical));
			expect(() => syncPluginManifests(directory, true)).toThrow(
				/differs from plugin.json/,
			);
			for (const host of ["claude", "devin", "opencode"]) {
				const files = packageFiles({ root: directory, host });
				const manifest =
					host === "opencode" ? "plugin.json" : `.${host}-plugin/plugin.json`;
				expect(decode(files, manifest)).toMatchObject({
					name: "tedix",
					version: "9.8.7",
				});
			}
		}));

	test("development upload reuses one app without adding a second MCP connection", () => {
		const appId = `asdk_app_${"a".repeat(32)}`;
		const pluginName = "dev-fixture";
		const files = packageFiles({ host: "chatgpt-dev", appId, pluginName });
		const canonical = decode(packageFiles(), "plugin.json");
		expect(decode(files, "plugin.json")).toMatchObject({
			name: pluginName,
			version: canonical.version,
		});
		expect(decode(files, ".app.json")).toEqual({
			apps: { [pluginName]: { id: appId } },
		});
		expect(files.has("mcp.json")).toBe(false);
		expect(files.has(".mcp.json")).toBe(false);
		expect(
			decode(files, "plugin.json").extensions["com.openai"],
		).not.toHaveProperty("review");
		expect(
			canonical.extensions["com.openai"].review.test_cases.positive,
		).toHaveLength(5);
		expect(decode(files, ".codex-plugin/plugin.json")).not.toHaveProperty(
			"mcpServers",
		);
		expect(() => packageFiles({ appId })).toThrow(/--app-id/);
		expect(() => packageFiles({ host: "chatgpt-dev", appId })).toThrow(
			/--plugin-name/,
		);
		expect(() =>
			packageFiles({ host: "chatgpt-dev", appId, local: true }),
		).toThrow(/--app-id/);
		for (const [path, contents] of packageFiles())
			if (path.startsWith("skills/") || path.startsWith("assets/"))
				expect(files.get(path)).toEqual(contents);
	});

	test("every host ships Workspace Output placement refusal rules", () => {
		for (const host of ["openai", "claude"])
			for (const local of [false, true]) {
				const files = packageFiles({ host, local });
				const skill = new TextDecoder()
					.decode(files.get("skills/tedix-workspace-output/SKILL.md"))
					.replace(/\s+/g, " ");
				for (const rule of [
					"Never call `os.create_os_output` without an explicit, non-empty `workspaceId`",
					"If it is missing, stop the create",
					"compare its name and description with the content",
					"Stop on a clear mismatch: a finance Workspace cannot receive non-finance content",
					"Use a client organization only for content the client should see",
					"Internal notes about a client go in the Tedix organization client Workspace linked to that client project",
					"Competitor comparisons go in a private Workspace",
					"blocked by an approval or scope, stop and report the exact error",
					"Never fall back to a different Workspace, even if a brief explicitly says to use one as a fallback",
				])
					expect(skill).toContain(rule);
			}
	});

	test("every host artifact includes nested skill references", () =>
		withDirectory((directory) => {
			cpSync(ROOT, directory, { recursive: true });
			const path = "skills/tedix-resume-work/references/nested/lifecycle.md";
			mkdirSync(join(directory, "skills/tedix-resume-work/references/nested"), {
				recursive: true,
			});
			writeFileSync(join(directory, path), "Shipped lifecycle steps.\n");
			for (const host of ["openai", "claude"])
				for (const local of [false, true]) {
					const files = packageFiles({ root: directory, host, local });
					expect(new TextDecoder().decode(files.get(path))).toBe(
						"Shipped lifecycle steps.\n",
					);
				}
		}));

	test("lifecycle and factory procedures ship for every host and the public repository", () => {
		const artifacts = [pluginRepoFiles()];
		for (const host of ["openai", "claude"])
			for (const local of [false, true])
				artifacts.push(packageFiles({ host, local }));
		for (const path of [
			"skills/tedix-resume-work/references/work-lifecycle.md",
			"skills/tedix-session-guide/references/work-lifecycle.md",
			"skills/tedix-guardian-session/references/work-lifecycle.md",
			"skills/tedix-factory/SKILL.md",
		]) {
			const source = readFileSync(join(ROOT, path), "utf8");
			for (const files of artifacts)
				expect(new TextDecoder().decode(files.get(path) as Uint8Array)).toBe(
					source,
				);
		}
	});

	test("repository instructions and their public mirror use task-based routing", () => {
		const root = readFileSync(join(ROOT, "../../AGENTS.md"), "utf8");
		const published = readFileSync(
			join(ROOT, "../../docs/public/AGENTS.md"),
			"utf8",
		);
		expect(published.slice(published.indexOf("# Working on Tedix"))).toBe(root);
		const text = root.replace(/\s+/g, " ");
		expect(text).toContain(
			"Prefer the authenticated Tedix MCP connection for remote Tedix operations",
		);
		expect(text).toContain(
			"CLI example, not a requirement to choose that surface",
		);
		expect(text).toContain(
			"obtain an admitted Attempt under this session's verified executor identity",
		);
	});

	test("every host ships task-based MCP routing and compatible Attempt safeguards", () => {
		const artifacts = [pluginRepoFiles()];
		for (const host of ["openai", "claude"])
			for (const local of [false, true])
				artifacts.push(packageFiles({ host, local }));
		const lifecyclePaths = [
			"skills/tedix-resume-work/references/work-lifecycle.md",
			"skills/tedix-session-guide/references/work-lifecycle.md",
			"skills/tedix-guardian-session/references/work-lifecycle.md",
		];
		for (const files of artifacts) {
			const text = (path: string) =>
				new TextDecoder().decode(files.get(path)).replace(/\s+/g, " ");
			const guide = text("skills/tedix-session-guide/SKILL.md");
			expect(guide).toContain("“check work items” uses MCP even in a checkout");
			expect(guide).toContain("“inspect the local supervisor” uses the CLI");
			expect(guide).toContain(
				"Before engineering mutations, verify executor identity and obtain an admitted Attempt",
			);
			expect(guide).toContain(
				"Do not mix MCP-managed and CLI-managed Attempt state unless session and fence handling are verified compatible",
			);
			expect(guide).not.toContain(
				"Tedix repository engineering uses the installed CLI",
			);
			const lifecycles = lifecyclePaths.map(text);
			expect(new Set(lifecycles).size).toBe(1);
			for (const lifecycle of lifecycles) {
				expect(lifecycle).toContain(
					"MCP start does not populate the CLI Attempt store",
				);
				expect(lifecycle).toContain("never reconstruct that store manually");
				expect(lifecycle).toContain(
					"Only a successful start grants execution authority",
				);
				expect(lifecycle).toContain(
					"Stop Attempt-owned writes if its lease expires or ownership changes",
				);
				expect(lifecycle).toContain(
					"never substitute an owner-host session for a different machine executor",
				);
			}
		}
	});

	test("rejects symlinked skill files and directories", () =>
		withDirectory((directory) => {
			cpSync(ROOT, directory, { recursive: true });
			const link = join(directory, "skills/linked-reference");
			for (const target of [join(ROOT, "README.md"), join(ROOT, "skills")]) {
				symlinkSync(target, link);
				expect(() => packageFiles({ root: directory })).toThrow(
					/regular in-tree file or directory/,
				);
				rmSync(link);
			}
		}));

	test("cloud has one identity and no local or operational files", () => {
		const files = packageFiles();
		expect(files.has("skills/tedix-session-guide/SKILL.md")).toBe(true);
		expect(files.has("skills/review-tedix/references/AGENT-REVIEW.md")).toBe(
			true,
		);
		expect(
			new TextDecoder().decode(files.get("skills/review-tedix/SKILL.md")!),
		).not.toContain("github.com/tedix-hq/tedix/blob/main/AGENT-REVIEW.md");
		expect(files.has("mcp.json")).toBe(true);
		expect(
			[...files.keys()].some((name) => /^(hooks\/|review\/|\.)/.test(name)),
		).toBe(false);
		// Skill assets are starter files people copy (for example a gadget's
		// server.ts); no other script or source file ships in the plugin.
		expect(
			[...files.keys()].some(
				(name) =>
					/\.(py|ts)$/.test(name) && !/^skills\/[^/]+\/assets\//.test(name),
			),
		).toBe(false);
		expect(decode(files, "plugin.json").name).toBe("tedix");
		expect(decode(files, "mcp.json").mcpServers.tedix).toMatchObject({
			url: "https://directory.mcp.tedix.dev/mcp",
			extensions: {
				"com.openai": {
					auth: {
						baseScopes: [],
						defaultScopes: [],
					},
				},
			},
		});
		expect(
			decode(files, "plugin.json").extensions["com.openai"].review.test_cases,
		).toEqual(
			JSON.parse(readFileSync(join(ROOT, "review/cases.json"), "utf8")),
		);
	});

	test("local adds only hooks.json and compatibility manifests", () => {
		const cloud = packageFiles();
		const local = packageFiles({ local: true });
		expect(
			new Set([...local.keys()].filter((name) => !cloud.has(name))),
		).toEqual(
			new Set([".mcp.json", ".codex-plugin/plugin.json", "hooks/hooks.json"]),
		);
		const hooks = decode(local, "hooks/hooks.json").hooks;
		expect(decode(local, "mcp.json").mcpServers.tedix.url).toBe(
			"https://connect.mcp.tedix.dev/mcp",
		);
		expect(new Set(Object.keys(hooks))).toEqual(EVENTS);
		// The status reporter observes every turn boundary and runs in the
		// background, except at Codex's SessionEnd, which runs synchronously.
		const status = handlers(hooks).filter(
			(handler) => hookName(handler) === "status",
		);
		expect(status).toHaveLength(7);
		const sessionEnd = new Set(handlers({ SessionEnd: hooks.SessionEnd }));
		expect(
			status
				.filter((handler) => !sessionEnd.has(handler))
				.every((handler) => handler.async === true),
		).toBe(true);
		// Recording handlers run in the background and cannot block or steer the session.
		const capture = handlers(hooks).filter((handler) =>
			hookName(handler)?.startsWith("capture-"),
		);
		expect(capture).toHaveLength(2);
		expect(capture.every((handler) => handler.async === true)).toBe(true);
		expect(handlers(hooks).every((handler) => hookName(handler))).toBe(true);
		expect(decode(local, ".codex-plugin/plugin.json").name).toBe("tedix");
		expect(
			decode(local, "plugin.json").extensions["com.openai"].publication
				.release_notes,
		).toContain("run by the installed Tedix CLI");
	});

	test("focus uses prompt context and never a Stop handler in either host", () => {
		for (const host of ["openai", "claude"]) {
			const hooks = decode(
				packageFiles({ host, local: true }),
				"hooks/hooks.json",
			).hooks;
			expect(
				handlers({ UserPromptSubmit: hooks.UserPromptSubmit }).filter(
					(h) => hookName(h) === "session-start",
				),
			).toHaveLength(1);
			expect(
				handlers({ Stop: hooks.Stop }).some(
					(h) => hookName(h) === "session-start",
				),
			).toBe(false);
		}
	});

	test("prompt context fits the limit both installed plugins declare", () => {
		// The Codex source and packaged hook both declare the context limit.
		const declared = [
			JSON.parse(readFileSync(join(ROOT, "config/host-hooks.json"), "utf8"))
				.hooks,
			decode(packageFiles({ local: true }), "hooks/hooks.json").hooks,
		].map((hooks) =>
			handlers(hooks)
				.filter((handler) => hookName(handler) === "prompt-context")
				.map((handler) => handler.additionalContextLimit),
		);
		expect(declared).toEqual([[10100], [10100]]);
		expect(HOOK_BYTES).toBeLessThan(10100);
		for (const hooks of [
			JSON.parse(readFileSync(join(ROOT, "config/host-hooks.json"), "utf8"))
				.hooks,
			decode(packageFiles({ local: true }), "hooks/hooks.json").hooks,
		])
			expect(
				handlers(hooks).find(
					(handler) => hookName(handler) === "prompt-context",
				).command,
			).toBe(`${HOOK_GUARD}tedix hooks prompt-context`);
	});

	test("reproducible and does not overwrite", () =>
		withDirectory((directory) => {
			const first = join(directory, "first.zip");
			const second = join(directory, "second.zip");
			build(first);
			build(second);
			expect(readFileSync(first).equals(readFileSync(second))).toBe(true);
			expect(new Set(zipNames(readFileSync(first)))).toEqual(
				new Set(packageFiles().keys()),
			);
			expect(() => build(first)).toThrow(/EEXIST/);
		}));

	test.skipIf(!Bun.which("unzip"))("the archive is a valid stored ZIP", () =>
		withDirectory((directory) => {
			const path = join(directory, "plugin.zip");
			build(path, { local: true });
			const listing = Bun.spawnSync(["unzip", "-t", path]);
			expect(listing.stdout.toString()).toContain("No errors detected");
		}),
	);

	test("claude uses its native format and no cloud executables", () => {
		const files = packageFiles({ host: "claude" });
		expect(decode(files, ".claude-plugin/plugin.json").name).toBe("tedix");
		expect(decode(files, ".mcp.json")).toEqual({
			mcpServers: {
				tedix: { type: "http", url: "https://connect.mcp.tedix.dev/mcp" },
			},
		});
		expect(decode(files, ".mcp.json")).toEqual(
			JSON.parse(readFileSync(join(ROOT, ".mcp.json"), "utf8")),
		);
		expect(files.has("plugin.json")).toBe(false);
		expect(files.has("mcp.json")).toBe(false);
		expect(
			[...files.keys()].some((name) =>
				/^(hooks\/|\.codex-plugin\/|review\/)/.test(name),
			),
		).toBe(false);
		expect(
			new Set([...files.keys()].filter((name) => name.startsWith("skills/"))),
		).toEqual(
			new Set(
				[...packageFiles().keys()].filter((name) => name.startsWith("skills/")),
			),
		);
	});

	test("claude local hooks are guarded shell commands and not duplicated", () => {
		const files = packageFiles({ host: "claude", local: true });
		const manifest = decode(files, ".claude-plugin/plugin.json");
		expect(manifest).not.toHaveProperty("hooks");
		expect(manifest).not.toHaveProperty("mcpServers");
		const hooks = decode(files, "hooks/hooks.json").hooks;
		expect(new Set(Object.keys(hooks))).toEqual(EVENTS);
		for (const [event, definitions] of Object.entries<any[]>(hooks))
			for (const definition of definitions)
				for (const handler of definition.hooks) {
					expect(handler).not.toHaveProperty("additionalContextLimit");
					expect(handler).not.toHaveProperty("args");
					const name = hookName(handler);
					expect(name).toBeDefined();
					if (event === "SessionStart") expect(name).toBe("session-start");
					if (event === "Stop")
						expect([
							"session-start",
							"capture-stop",
							"await-input",
							"status",
						]).toContain(name);
					if (event === "PreToolUse") expect(name).toBe("situational-recall");
					if (
						![
							"Stop",
							"UserPromptSubmit",
							"SessionStart",
							"PreToolUse",
						].includes(event)
					)
						expect(name).toBe("status");
				}
		expect(
			[...files.keys()].filter((name) => name.startsWith("hooks/")),
		).toEqual(["hooks/hooks.json"]);
	});

	test("only Claude Code gets the background rewake hook", () => {
		const claude = handlers(
			decode(packageFiles({ host: "claude", local: true }), "hooks/hooks.json")
				.hooks,
		).filter((handler) => hookName(handler) === "await-input");
		expect(claude).toHaveLength(1);
		expect(claude[0]!.asyncRewake).toBe(true);
		// Codex cannot be woken; a synchronous four-hour Stop would hold its turn.
		const openai = decode(packageFiles({ local: true }), "hooks/hooks.json");
		expect(handlers(openai.hooks).some((handler) => handler.asyncRewake)).toBe(
			false,
		);
		expect(new Set(Object.keys(openai.hooks))).toEqual(EVENTS);
		// Codex continues from a synchronous Stop hook instead; Claude never gets it.
		const awaitDraft = handlers({ Stop: openai.hooks.Stop }).filter(
			(handler) => hookName(handler) === "await-input",
		);
		expect(awaitDraft).toEqual([
			{
				type: "command",
				command: `${HOOK_GUARD}tedix hooks await-input --host codex`,
				timeout: 320,
			},
		]);
		expect(
			handlers(
				decode(
					packageFiles({ host: "claude", local: true }),
					"hooks/hooks.json",
				).hooks,
			).some(
				(handler) =>
					hookName(handler) === "await-input" && !handler.asyncRewake,
			),
		).toBe(false);
		expect(
			Object.values<any[]>(openai.hooks).every((definitions) =>
				definitions.every((definition) => definition.hooks.length > 0),
			),
		).toBe(true);
		// Codex warns about async or slow SessionEnd hooks, and a warning hid
		// whether the hooks were trusted.
		for (const handler of handlers({ SessionEnd: openai.hooks.SessionEnd })) {
			expect(handler.async).toBeUndefined();
			expect(handler.timeout).toBeLessThanOrEqual(3);
		}
	});

	test("every source hook is guarded against a missing CLI", () => {
		const hooks = JSON.parse(
			readFileSync(join(ROOT, "config/host-hooks.json"), "utf8"),
		).hooks;
		expect(handlers(hooks).every((handler) => hookName(handler))).toBe(true);
	});

	test.skipIf(!Bun.which("sh"))(
		"the guard is a silent no-op without the CLI and transparent with it",
		() =>
			withDirectory((directory) => {
				const sh = Bun.which("sh")!;
				const command = `${HOOK_GUARD}tedix hooks await-input`;
				const missing = Bun.spawnSync([sh, "-c", command], {
					env: { PATH: directory },
				});
				expect(missing.exitCode).toBe(0);
				expect(missing.stdout.toString()).toBe("");
				expect(missing.stderr.toString()).toBe("");
				const cli = join(directory, "tedix");
				writeFileSync(cli, '#!/bin/sh\necho "$@" >&2\nexit 2\n');
				chmodSync(cli, 0o755);
				const present = Bun.spawnSync([sh, "-c", command], {
					env: { PATH: `${directory}:/usr/bin:/bin` },
				});
				expect(present.exitCode).toBe(2);
				expect(present.stderr.toString()).toBe("hooks await-input\n");
			}),
	);

	test("the README states the minimum CLI that session-start enforces", () => {
		expect(readFileSync(join(ROOT, "README.md"), "utf8")).toContain(
			`The local hooks need Tedix CLI ${MIN_CLI} or later.`,
		);
	});

	test("packaged session-start gates work without GNU version sort", () =>
		withDirectory((directory) => {
			const sort = join(directory, "sort");
			writeFileSync(
				sort,
				'#!/bin/sh\nfor arg do [ "$arg" = -V ] && { echo "sort: illegal option -- V" >&2; exit 2; }; done\nexec /usr/bin/sort "$@"\n',
			);
			chmodSync(sort, 0o755);
			const cli = join(directory, "tedix");
			writeFileSync(
				cli,
				'#!/bin/sh\n[ "$1" = --version ] && { echo "$TEST_CLI_VERSION"; exit 0; }\necho "$@"\n',
			);
			chmodSync(cli, 0o755);
			for (const host of ["openai", "claude"]) {
				const hooks = decode(
					packageFiles({ host, local: true }),
					"hooks/hooks.json",
				).hooks;
				const command = hooks.SessionStart[0].hooks[0].command;
				for (const version of [
					"0.19.2",
					"0.19.3",
					MIN_CLI,
					"0.19.100",
					"0.20.0",
					"1.0.0",
				]) {
					const result = spawnSync("/bin/sh", ["-c", command], {
						env: {
							PATH: `${directory}:/usr/bin:/bin`,
							TEST_CLI_VERSION: version,
						},
						encoding: "utf8",
					});
					expect(result.status).toBe(0);
					expect(result.stderr).toBe("");
					expect(result.stdout).toBe(
						version === "0.19.2" || version === "0.19.3"
							? `Tedix preflight: CLI ${version} is older than ${MIN_CLI}, which this plugin needs; run tedix update.\n`
							: "hooks session-start\n",
					);
				}
			}
		}));

	test("explicit local endpoint and remote validation", () => {
		for (const url of [
			"http://localhost:8787/mcp",
			"http://127.0.0.1:8787/mcp",
			"http://[::1]:8787/mcp",
			"http://local-tedix-unified.localhost:3000/mcp",
		]) {
			const files = packageFiles({ host: "claude", local: true, mcpUrl: url });
			expect(decode(files, ".mcp.json").mcpServers.tedix.url).toBe(url);
			expect(() => packageFiles({ host: "claude", mcpUrl: url })).toThrow();
		}
		for (const url of [
			"http://example.com/mcp",
			"http://localhost.example.com/mcp",
			"http://.localhost/mcp",
			"https://user:secret@example.com/mcp",
			"https://example.com/mcp?token=secret",
			"https://example.com/mcp#token",
			"https://example.com:bad/mcp",
			"file:///tmp/mcp",
			"https://example.com\\evil/mcp",
		])
			expect(() =>
				packageFiles({ host: "claude", local: true, mcpUrl: url }),
			).toThrow();
		const files = packageFiles({
			host: "claude",
			mcpUrl: "https://example.com/mcp",
		});
		expect(decode(files, ".mcp.json").mcpServers.tedix.url).toBe(
			"https://example.com/mcp",
		);
		expect(() => packageFiles({ mcpUrl: "https://example.com/mcp" })).toThrow();
		expect(() => packageFiles({ host: "unknown" })).toThrow();
	});

	test("a local bearer is only an explicit environment reference", () => {
		const files = packageFiles({
			host: "claude",
			local: true,
			mcpUrl: "http://localhost:3000/mcp",
			mcpBearerEnv: "TEDIX_MCP_BEARER_TOKEN",
		});
		expect(decode(files, ".mcp.json").mcpServers.tedix.headers).toEqual({
			Authorization: "Bearer ${TEDIX_MCP_BEARER_TOKEN}",
		});
		for (const options of [
			{},
			{ host: "claude" },
			{ host: "claude", local: true },
			{
				host: "claude",
				local: true,
				mcpUrl: "http://localhost:3000/mcp",
				mcpBearerEnv: "secret-token",
			},
		])
			expect(() =>
				packageFiles({ mcpBearerEnv: "TOKEN", ...options }),
			).toThrow();
	});

	test("claude reproducible artifacts", () =>
		withDirectory((directory) => {
			for (const local of [false, true]) {
				const first = join(directory, `first-${local}.zip`);
				const second = join(directory, `second-${local}.zip`);
				build(first, { host: "claude", local });
				build(second, { host: "claude", local });
				expect(readFileSync(first).equals(readFileSync(second))).toBe(true);
			}
		}));
});

test("local SessionStart hooks have room and time for the open request ledger", () => {
	const openai = decode(
		packageFiles({ local: true }),
		"hooks/hooks.json",
	).hooks;
	const start = handlers(openai).find(
		(handler) => hookName(handler) === "session-start",
	);
	expect(start.timeout).toBe(30);
	expect(start.additionalContextLimit).toBeGreaterThanOrEqual(HOOK_BYTES);
	const claude = decode(
		packageFiles({ host: "claude", local: true }),
		"hooks/hooks.json",
	).hooks;
	expect(
		handlers(claude).find((handler) => hookName(handler) === "session-start")
			.timeout,
	).toBe(30);
});
