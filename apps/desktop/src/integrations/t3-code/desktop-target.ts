export const t3DesktopConfig = {
	name: "T3 Code",
	file: "T3 Code.app",
	altFiles: ["T3 Code (Beta).app"] as readonly string[],
	bundle: "com.t3tools.t3code",
	binary: "t3",
	homeFolder: ".t3",
	homeCommands: [".t3/bin/t3", ".local/bin/t3"] as readonly string[],
	pathCommands: ["t3"] as readonly string[],
	downloadUrl: "https://github.com/pingdotgg/t3code/releases",
	installerReleaseRepo: "pingdotgg/t3code",
	say: "Open T3 Code and check that at least one agent is ready, then choose Check connection.",
	signInSay:
		"Open T3 Code, set up at least one agent on its Welcome screen, then choose Check connection.",
	// `t3 mcp url` came with T3 Code 0.1.17.
	runEvents: {
		addressCommand: ["mcp", "url", "--json"] as readonly string[],
		event: "thread.run_settled",
		scopes: ["orchestration:read"] as readonly string[],
		turnOnSay:
			"Turn on T3 Connect in T3 Code under Settings → Sharing & access, then try again.",
		retrySay:
			"T3 Code did not give its address. Open T3 Code, update it to 0.1.17 or later, then try again.",
	},
};
