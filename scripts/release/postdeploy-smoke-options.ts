const DEFAULT_SESSION_KEY = "github-actions:tedix-postdeploy-smoke";

export interface SmokeOptions {
	health: string[];
	expectedShas?: Record<string, string>;
	shaFields?: Record<string, string>;
	mcpUrl?: string;
	connectUrl?: string;
	schemaProbesFile?: string;
	organization?: string;
	principal?: string;
	sessionKey: string;
	report?: string;
}

export function parseArgs(argv: string[]): SmokeOptions {
	const options: SmokeOptions = {
		health: [],
		sessionKey: DEFAULT_SESSION_KEY,
	};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (value === undefined || value.startsWith("--"))
			throw new Error(`${flag} needs a value`);
		i++;
		if (flag === "--health") options.health.push(value);
		else if (flag === "--mcp-url") options.mcpUrl = value;
		else if (flag === "--connect-url") options.connectUrl = value;
		else if (flag === "--mcp-schema-probes") options.schemaProbesFile = value;
		else if (flag === "--organization") options.organization = value;
		else if (flag === "--principal") options.principal = value;
		else if (flag === "--session-key") options.sessionKey = value;
		else if (flag === "--report") options.report = value;
		else if (flag === "--health-sha") {
			const match = value.match(/^(https?:\/\/.+)=(\w{40})$/);
			if (!match || !/^[a-f0-9]{40}$/.test(match[2]!))
				throw new Error("--health-sha needs URL=full-sha");
			(options.expectedShas ??= {})[match[1]!] = match[2]!;
		} else if (flag === "--health-sha-field") {
			const match = value.match(/^(https?:\/\/.+)=([a-zA-Z][a-zA-Z0-9]*)$/);
			if (!match) throw new Error("--health-sha-field needs URL=field");
			(options.shaFields ??= {})[match[1]!] = match[2]!;
		} else throw new Error(`Unknown option ${flag}`);
	}
	if (options.mcpUrl && !options.organization)
		throw new Error("--mcp-url needs --organization");
	if (options.schemaProbesFile && !options.mcpUrl)
		throw new Error("--mcp-schema-probes needs --mcp-url");
	if (options.connectUrl && (options.health.length || options.mcpUrl))
		throw new Error(
			"--connect-url runs separately from --health and --mcp-url",
		);
	if (!options.health.length && !options.mcpUrl && !options.connectUrl)
		throw new Error(
			"Nothing to check: pass --health, --mcp-url or --connect-url",
		);
	for (const [flag, entries] of [
		["--health-sha", options.expectedShas],
		["--health-sha-field", options.shaFields],
	] as const) {
		for (const url of Object.keys(entries ?? {})) {
			if (!options.health.includes(url))
				throw new Error(`${flag} URL is not in --health: ${url}`);
		}
	}
	return options;
}
