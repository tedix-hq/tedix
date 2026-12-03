export const threadHostDesktopConfig = {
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
};
