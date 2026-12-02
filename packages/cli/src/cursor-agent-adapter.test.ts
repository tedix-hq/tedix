import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acpConformanceFixture,
	fictionalAcpAgent,
	stopFictionalAcpAgents,
} from "./acp-agent.test-support";
import { adapterConformance } from "./agent-conformance.test-support";
import { AgentRuntime } from "./agent-runtime";
import { cursorAdapter } from "./cursor-agent-adapter";

const directories: string[] = [];
afterEach(() => {
	stopFictionalAcpAgents();
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
function directory() {
	const path = mkdtempSync(join(tmpdir(), "cursor-adapter-"));
	directories.push(path);
	return path;
}

adapterConformance("cursor", () => {
	const dir = directory();
	const agent = fictionalAcpAgent(dir, { name: "agent" });
	return acpConformanceFixture(
		dir,
		agent,
		cursorAdapter({ executable: agent.executable, setupTimeoutMs: 1000 }),
		"fictional",
	);
});

it.each([
	["force", "selected"],
	["default", "cancelled"],
])(
	"signs in with Cursor's own login and answers a %s-mode request as %s",
	async (mode, outcome) => {
		const dir = directory();
		const agent = fictionalAcpAgent(dir, {
			name: "agent",
			authMethods: ["other", "cursor_login"],
			turn: `record('permission-answer', await request('session/request_permission', { options: [{ optionId: 'reject', kind: 'reject_once' }, { optionId: 'once', kind: 'allow_once' }] }));
update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
reply({ stopReason: 'end_turn' });`,
		});
		const adapter = cursorAdapter({ executable: agent.executable });
		const runtime = new AgentRuntime(adapter);
		const session = await runtime.openSession({
			cwd: dir,
			model: "fictional",
			settings: { mode },
		});
		try {
			await runtime.startTurn(
				session,
				{ text: "brief", marker: "marker" },
				async () => {},
			);
			for await (const event of session.events)
				if (event.type === "turn_terminal") {
					expect(event.status).toBe("completed");
					break;
				}
		} finally {
			await session.close();
			await adapter.shutdown();
		}
		const calls = agent.calls();
		const methods = calls.map((call) => call.method);
		// Setup and the turn each start a process; both sign in before any session call.
		expect(
			calls
				.filter((call) => call.method === "authenticate")
				.map((call) => call.params),
		).toEqual([{ methodId: "cursor_login" }, { methodId: "cursor_login" }]);
		expect(methods.indexOf("authenticate")).toBeLessThan(
			methods.indexOf("session/new"),
		);
		expect(
			calls.find((call) => call.method === "permission-answer")?.params,
		).toEqual({
			outcome:
				outcome === "selected"
					? { outcome: "selected", optionId: "once" }
					: { outcome: "cancelled" },
		});
		expect(agent.count("sends")).toBe(1);
	},
);
