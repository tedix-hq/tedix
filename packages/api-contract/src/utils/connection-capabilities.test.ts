import { expect, it } from "vite-plus/test";
import type { ConnectionInventoryRow } from "../schemas/connection-inventory";
import {
	missingCapabilities,
	projectConnectionCapabilities,
} from "./connection-capabilities";
import { missingConnectionScopes } from "./connection-scopes";

const PROFILE_URL = "https://www.googleapis.com/auth/userinfo.profile";
const GMAIL = "https://www.googleapis.com/auth/gmail.modify";
const IDENTITY = ["openid", "email", "profile", PROFILE_URL];

function capabilities(granted: string[]) {
	const row = {
		provider: {
			appId: "google-gmail",
			enabled: true,
			supportedScopes: ["user"],
			credentialProfile: {
				scopeGroups: [
					{ id: "identity", label: "Identity", scopes: IDENTITY },
					{ id: "mail", label: "Mail", scopes: [GMAIL] },
				],
			},
		},
		scope: "user",
		accountState: "present",
		connection: { status: "connected", scopes: granted },
	} as unknown as ConnectionInventoryRow;
	return projectConnectionCapabilities(row);
}
const identityState = (granted: string[]) =>
	capabilities(granted).map(({ state }) => state);

it.each([["profile"], [PROFILE_URL]])(
	"treats a Google grant holding %s as complete",
	(profile) => {
		expect(identityState(["openid", "email", profile, GMAIL])).toEqual([
			"connected",
			"connected",
		]);
	},
);

it("reports only identity as incomplete when Google omitted profile", () => {
	const granted = ["openid", "email", GMAIL];
	expect(identityState(granted)).toEqual(["not_configured", "connected"]);
	expect(missingConnectionScopes(IDENTITY, granted)).toEqual([
		"profile",
		PROFILE_URL,
	]);
	// The account still does everything, so it is not called limited.
	expect(missingCapabilities(capabilities(granted))).toEqual([]);
	expect(
		missingCapabilities(capabilities(IDENTITY)).map(({ id }) => id),
	).toEqual(["mail"]);
});

it("compares a Google app without declared permissions with what sign-in asks for", () => {
	const DOCS = "https://www.googleapis.com/auth/documents";
	const DRIVE = "https://www.googleapis.com/auth/drive.readonly";
	const state = (availableScopes: string[], scopes: string[]) =>
		projectConnectionCapabilities({
			provider: { enabled: true, supportedScopes: ["user"], availableScopes },
			scope: "user",
			accountState: "present",
			connection: { status: "connected", scopes },
		} as unknown as ConnectionInventoryRow)[0]?.state;
	const google = [...IDENTITY, DOCS, DRIVE];
	expect(state(google, ["openid", "email", DRIVE])).toBe("not_configured");
	expect(state(google, ["openid", "email", DOCS, DRIVE])).toBe("connected");
	// Full Drive access also opens documents; read-only Drive cannot edit them.
	expect(state(google, ["https://www.googleapis.com/auth/drive"])).toBe(
		"connected",
	);
	// Notion reports no permissions, so nothing can be called missing.
	expect(state(["default"], [])).toBe("connected");
});
