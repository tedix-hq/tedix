import { spawnSync } from "node:child_process";

/**
 * The designated test accounts' addresses, for Check lanes that sign in through
 * the normal /login page (docs/public/agent-guide.md): an admin, and a plain
 * member without billing access. They come from this machine's private
 * configuration only: the dispatcher's own environment, or a macOS Keychain
 * item of the same name. They are never logged.
 */
export const TEST_SIGNIN_ENV = {
	admin: "TEDIX_TEST_SIGNIN_EMAIL",
	member: "TEDIX_TEST_MEMBER_SIGNIN_EMAIL",
} as const;
export type TestAccount = keyof typeof TEST_SIGNIN_ENV;

function readKeychainAddress(name: string): string | undefined {
	if (process.platform !== "darwin") return;
	const result = spawnSync(
		"/usr/bin/security",
		["find-generic-password", "-s", name, "-w"],
		{ encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
	);
	if (result.status !== 0) return;
	return result.stdout.trim() || undefined;
}

/** Only an independent Check of another Work gets the addresses. */
export function checkLaneTestSignInEnv(
	item: { metadata?: { reviewStep?: unknown } | null },
	env: NodeJS.ProcessEnv = process.env,
	readKeychain: (name: string) => string | undefined = readKeychainAddress,
): NodeJS.ProcessEnv | undefined {
	if (item.metadata?.reviewStep !== "check") return;
	const found: NodeJS.ProcessEnv = {};
	for (const name of Object.values(TEST_SIGNIN_ENV)) {
		const address = env[name]?.trim() || readKeychain(name);
		if (address && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))
			found[name] = address;
	}
	return Object.keys(found).length ? found : undefined;
}
