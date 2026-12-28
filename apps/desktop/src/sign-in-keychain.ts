/**
 * Asks the login Keychain for another browser's cookie key, inside this
 * process, so macOS names Tedix in its question. Through `/usr/bin/security`,
 * "Always Allow" would let every program on this Mac read the key.
 */
import { join } from "node:path";
import { app } from "electron";

type Binding = {
	AsyncEntry: new (
		service: string,
		account: string,
	) => { getPassword(): Promise<string | null> };
};

/** An object so a test can answer in place of the person's Keychain. */
export const keychain = {
	async read(service: string, account: string) {
		const loaded = { exports: {} as Binding };
		// scripts/fetch-keyring.ts puts it there.
		process.dlopen(
			loaded,
			join(
				app.getAppPath(),
				"out",
				"keyring",
				`keyring.darwin-${process.arch}.node`,
			),
		);
		return new loaded.exports.AsyncEntry(service, account).getPassword();
	},
};
