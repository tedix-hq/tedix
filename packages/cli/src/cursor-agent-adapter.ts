import type { AgentAdapter } from "./agent-adapter";
import { acpLaneAdapter, type AcpLaneAdapterOptions } from "./acp-lane-adapter";
import { laneChildEnv } from "./lane-child-env";

/** Cursor session ids are opaque tokens; keep them to a safe argv shape. */
const cursorSessionId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Cursor runs `agent acp` behind the shared ACP lane adapter. */
export function cursorAdapter(
	options: AcpLaneAdapterOptions & { executable?: string } = {},
): AgentAdapter & { shutdown(): Promise<void> } {
	return acpLaneAdapter(
		{
			label: "Cursor",
			row: {
				command: options.executable ?? "agent",
				args: ["acp"],
				signIn: "Run `agent login` to sign in to Cursor",
				authMethods: ["cursor_login"],
				permissionModes: {
					// Headless turns cannot ask a person; force answers each request with allow-once.
					force: { approve: true },
					default: {},
				},
				model: { fallbackMethod: "session/set_model" },
				cancelGraceMs: 5000,
				childLiveness: true,
			},
			env: laneChildEnv,
			settings: (settings) => ({
				permissionMode:
					typeof settings.mode === "string" ? settings.mode : "force",
			}),
			validate(open) {
				if (open.resume && !cursorSessionId.test(open.resume.sessionId))
					throw new Error("Invalid Cursor native session");
			},
			describe: (model) => ({ model: model ?? "", modelProvider: "cursor" }),
		},
		options,
	);
}
