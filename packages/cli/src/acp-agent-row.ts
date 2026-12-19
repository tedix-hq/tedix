export interface AcpAgentRow {
	command: string;
	args: string[];
	env?: Record<string, string | undefined>;
	signIn: string;
	/** Advertised auth method ids that reuse the CLI's own sign-in; the first offered is sent. */
	authMethods?: string[];
	/**
	 * A mode id, or extra launch args and whether permission requests are
	 * answered with the agent's allow-once option. Without a mode id the
	 * session keeps the agent's default mode.
	 */
	permissionModes: Record<
		string,
		string | { modeId?: string; args?: string[]; approve?: boolean }
	>;
	model: { fallbackMethod: "session/set_model" };
	cancelGraceMs: number;
	/** Only the agent's child processes count as turn activity, not the agent's own CPU. */
	childLiveness?: boolean;
}
