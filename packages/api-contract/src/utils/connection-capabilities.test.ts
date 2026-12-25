import { expect, it } from "vite-plus/test";
import type { ConnectionInventoryRow } from "../schemas/connection-inventory";
import { projectConnectionCapabilities } from "./connection-capabilities";
import { missingConnectionScopes } from "./connection-scopes";

const PROFILE_URL = "https://www.googleapis.com/auth/userinfo.profile";
const GMAIL = "https://www.googleapis.com/auth/gmail.modify";
const IDENTITY = ["openid", "email", "profile", PROFILE_URL];

function identityState(granted: string[]) {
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
	return projectConnectionCapabilities(row).map(({ state }) => state);
}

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
});
