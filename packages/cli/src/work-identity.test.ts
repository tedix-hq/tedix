import { afterEach, describe, expect, mock, test } from "bun:test";
import type { WorkContext } from "./work";
import { oauthHarnessGuard } from "./work-identity";
import { setProcessTableReader } from "./host-ancestry";
import type { ColorMode } from "./terminal";

const ENV_KEYS = [
	"TEDIX_AGENT_SESSION",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDECODE",
	"DEVIN_SESSION_ID",
	"CODEX_SESSION_ID",
	"CODEX_THREAD_ID",
	"CODEX_SANDBOX",
	"CODEX_HOME",
	"CURSOR_TRACE_ID",
	"CURSOR_AGENT",
	"TEDIX_CONFIG_DIR",
] as const;
const savedEnv = Object.fromEntries(
	ENV_KEYS.map((key) => [key, process.env[key]]),
);
const originalPpid = process.ppid;

afterEach(() => {
	setProcessTableReader(() => []);
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	Object.defineProperty(process, "ppid", {
		configurable: true,
		value: originalPpid,
	});
});

function clearIdentityEnv(): void {
	for (const key of ENV_KEYS) delete process.env[key];
}

function context(overrides: Partial<WorkContext> = {}): WorkContext {
	return {
		client: {} as WorkContext["client"],
		color: { enabled: false } satisfies ColorMode,
		json: false,
		workspace: "connect",
		attemptStore: {
			get: mock(() => "attempt-1"),
			set: mock(() => undefined),
			remove: mock(() => true),
		},
		work: {},
		...overrides,
	};
}

describe("work identity primitives", () => {
	test("guards stored-login harnesses unless explicitly overridden", () => {
		clearIdentityEnv();
		process.env.CODEX_SESSION_ID = "external";
		const ctx = context({ authSource: "stored-login:connect" });
		expect(oauthHarnessGuard(ctx)).toMatchObject({
			code: "EXTERNAL_AGENT_IDENTITY_REQUIRED",
			status: 409,
		});
		ctx.work.operatorOverride = true;
		expect(oauthHarnessGuard(ctx)).toBeUndefined();
	});
});
