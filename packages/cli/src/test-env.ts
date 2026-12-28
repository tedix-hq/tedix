import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProcessTableReader } from "./host-ancestry";

/**
 * Bun test preload: start every test file without the caller's Tedix or
 * harness identity. Launched agent shells export these, and the CLI would
 * otherwise pick up a real credential or session; tests set what they need.
 */
const HARNESS_SESSION_ENV = [
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDE_PID",
	"CODEX_SESSION_ID",
	"CODEX_THREAD_ID",
	"CODEX_VERSION",
	"CURSOR_TRACE_ID",
];

for (const name of Object.keys(process.env)) {
	if (name.startsWith("TEDIX_") || HARNESS_SESSION_ENV.includes(name)) {
		delete process.env[name];
	}
}

// Without this, code that falls back to the default folder waits for the locks
// of the runners working on this computer.
const configDirectory = mkdtempSync(join(tmpdir(), "tedix-cli-test-config-"));
process.env.TEDIX_CONFIG_DIR = configDirectory;
afterAll(() => rmSync(configDirectory, { recursive: true, force: true }));

const machineAdmissionDirectory = mkdtempSync(
	join(tmpdir(), "tedix-cli-test-admission-"),
);
process.env.TEDIX_TEST_MACHINE_ADMISSION_DIR = machineAdmissionDirectory;
afterAll(() =>
	rmSync(machineAdmissionDirectory, { recursive: true, force: true }),
);

// The test runner's own host (a Codex or Claude shell) must not pick a session.
setProcessTableReader(() => []);
