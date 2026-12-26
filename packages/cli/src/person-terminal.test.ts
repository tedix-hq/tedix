import { expect, it } from "bun:test";
import { isPersonTerminal, personTerminalHeaders } from "./person-terminal";

const person = { TERM: "xterm-256color" };
const noAgent = () => undefined;

it("takes a command for a person's only in a terminal no agent runs", () => {
	expect(isPersonTerminal(person, true, noAgent)).toBe(true);
	expect(isPersonTerminal(person, false, noAgent)).toBe(false);
	expect(isPersonTerminal(person, true, () => "codex")).toBe(false);
	for (const key of [
		"CI",
		"CLAUDECODE",
		"CODEX_THREAD_ID",
		"TEDIX_AGENT_SESSION",
	])
		expect(
			isPersonTerminal({ ...person, [key]: "1" }, true, noAgent),
			key,
		).toBe(false);
});

it("names the terminal only for tedix usage with the person's own sign-in", () => {
	const signedIn = { oauthProvider: {} as never };
	expect(personTerminalHeaders("usage", signedIn, () => true)).toEqual({
		"X-Tedix-Person-Terminal": "1",
	});
	expect(personTerminalHeaders("work", signedIn, () => true)).toEqual({});
	expect(personTerminalHeaders("usage", signedIn, () => false)).toEqual({});
	expect(
		personTerminalHeaders("usage", { oauthProvider: undefined }, () => true),
	).toEqual({});
});
