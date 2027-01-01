import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { languageQuestion, offerLanguage } from "./mac-language";
import type { SpeechLanguage } from "./mac-listener";

test("downloads a language only after a yes and remembers a no", async () => {
	const file = join(mkdtempSync(join(tmpdir(), "language-")), "later.json");
	let state: SpeechLanguage = "needs_download";
	let asked = 0;
	const installed: string[] = [];
	const offer = (response?: number, wanted = false) =>
		offerLanguage({
			speech: {
				languages: async ([name]) => ({ [name!]: state }),
				install: async (name) => {
					installed.push(name);
					state = "ready";
					return true;
				},
			},
			name: "de-DE",
			until: "cloud",
			file,
			wanted,
			progress: () => {},
			ask: async () => {
				asked++;
				return response === undefined ? undefined : { response };
			},
		});
	// No moment to ask is not a no.
	expect(await offer()).toBe("later");
	asked = 0;
	expect(await offer(1)).toBe("later");
	expect(await offer(0)).toBe("later");
	expect({ asked, installed }).toEqual({ asked: 1, installed: [] });
	expect(await offer(0, true)).toBe("ready");
	expect(installed).toEqual(["de-DE"]);
	expect(await offer(0)).toBe("ready");
	expect(asked).toBe(2);
	state = "unsupported";
	expect(await offer(0)).toBe("unavailable");
});

test("says how speech works until the language is there", () => {
	const { message, detail } = languageQuestion("de-DE", "cloud");
	expect(message).toContain("Deutsch");
	expect(detail).toContain("Bis dahin läuft Deutsch über Tedix Cloud");
	expect(languageQuestion("es-ES", "cloud").message).toContain("Spanish");
});
