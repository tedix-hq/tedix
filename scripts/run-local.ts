#!/usr/bin/env bun

import { spawn } from "node:child_process";
import { join } from "node:path";
import { missingPrerequisites } from "./lib/local-prerequisites";
import { assertLauncherPortsAvailable } from "./lib/local-ports";
import { orExit, run, step } from "./lib/local-progress";

// `bun run-local` starts here on a fresh clone, before anything is installed:
// this file and what it imports at the top must not need a package.

const RUN_LOCAL_HELP = `Usage: bun run-local [options]

Start Tedix OS with isolated, persistent local data and a local owner identity.
No Tedix account or cloud credentials are required for the default offline mode.
Requires Bun 1.4+, genuine Node.js 22.23.4+, 24.22+ or 26.12+ on PATH (within
those majors), and a running Docker: the core store is a local PostgreSQL 17
server, one container and volume per state directory. Without Docker, set
TEDIX_LOCAL_POSTGRES_DIR to a PostgreSQL 17 installation (the folder that holds
bin/postgres) to run it from there, with its data in the state directory, or
TEDIX_LOCAL_CORE_DATABASE_URL to use a loopback Postgres you run yourself.

  --inference                       Enable paid Workers AI using your Wrangler login
  --workers-ai-account=<account-id>  Explicit 32-character Cloudflare billing account
  --inference=workers-ai            Explicit spelling of --inference
  --inference=local                 Use an OpenAI-compatible server on this computer
  --demo                            Seed a fictional sample company, sending off, in a separate directory
  --smoke                           Run bounded validation with temporary state
  --restart-smoke                   Validate persistence across two offline boots
  --ai-routing=auto|direct|gateway  Default: auto; check for the default gateway, or use Workers AI directly
  --ai-gateway=<id>                 Use a specific gateway (implies --ai-routing=gateway)
  --no-install                      Skip installing locked dependencies
  --verbose                         Stream every server log to this terminal
  --help                            Print this help without starting anything

Concurrent local stacks: set TEDIX_LOCAL_API_PORT, TEDIX_LOCAL_OS_PORT,
TEDIX_LOCAL_MCP_PORT and TEDIX_LOCAL_MCP_UI_PORT to unused ports (defaults:
8790, 3030, 3000, 3001).
Worker inspectors automatically use free ports, including OS and MCP.
Use separate checkouts for separate state, service registries and build output.
Stop each stack with Ctrl+C in its terminal.

For local AI, set TEDIX_LOCAL_MODEL_BASE_URL (for example, http://127.0.0.1:11434/v1)
and TEDIX_LOCAL_MODEL_IDS (comma-separated, first is the default), then run
bun run-local --inference=local. Set TEDIX_LOCAL_MODEL_API_KEY only if needed.
To enable pictures in workspace chat, list the model IDs that support pictures
in TEDIX_LOCAL_MODEL_VISION_IDS (comma-separated).
For Workers AI: bunx wrangler login, then bunx wrangler whoami to find your account ID.
Example: bun run-local --inference --workers-ai-account=<account-id>
Only model calls are remote and billable; application data stays local.
Normal state: .wrangler/run-local; demo state: .wrangler/run-local-demo.
`;

async function main(arguments_: string[]): Promise<void> {
	if (arguments_.includes("--help")) {
		console.log(RUN_LOCAL_HELP);
		return;
	}
	// The Mac app's build step starts no database and no server.
	const starts = !arguments_.includes("--build-only");
	const missing = missingPrerequisites({
		docker:
			starts &&
			!process.env.TEDIX_LOCAL_CORE_DATABASE_URL?.trim() &&
			!process.env.TEDIX_LOCAL_POSTGRES_DIR?.trim(),
	});
	if (missing.length)
		throw new Error(
			`Before Tedix can start:\n\n${missing.map((problem) => `- ${problem}`).join("\n")}\n\nThen run the same command again.`,
		);
	if (starts) {
		console.log(
			arguments_.includes("--demo")
				? "\n  Tedix with a sample company\n"
				: "\n  Start your local Tedix OS\n",
		);
		await assertLauncherPortsAvailable();
	}
	if (!arguments_.includes("--no-install")) {
		await step("Installing dependencies (about 2 GB the first time)", () =>
			run("bun", ["install", "--frozen-lockfile"]),
		);
		// This process looked for packages before they were there and does not
		// look again.
		process.exit(await inNewProcess(["--no-install", ...arguments_]));
	}
	const { startLocalStack } = await import("./local-stack");
	await startLocalStack(arguments_);
}

/** Runs the stack in its own process, and passes a stop on to it. */
function inNewProcess(arguments_: string[]): Promise<number> {
	const child = spawn(
		process.execPath,
		[join(import.meta.dirname, "local-stack.ts"), ...arguments_],
		{ stdio: "inherit" },
	);
	for (const signal of ["SIGINT", "SIGTERM"] as const)
		process.on(signal, () => child.kill(signal));
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => resolve(code ?? 1));
	});
}

await orExit(() => main(process.argv.slice(2)));
