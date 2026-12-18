import { spawnSync } from "node:child_process";

/**
 * The designated test account's address, for Check lanes that sign in through
 * the normal /login page (docs/public/agent-guide.md). It comes from this
 * machine's private configuration only: the dispatcher's own environment, or
 * a macOS Keychain item of the same name. It is never logged.
 */
export const TEST_SIGNIN_ENV = "TEDIX_TEST_SIGNIN_EMAIL";

function readKeychainAddress(): string | undefined {
	if (process.platform !== "darwin") return;
	const result = spawnSync(
		"/usr/bin/security",
		["find-generic-password", "-s", TEST_SIGNIN_ENV, "-w"],
		{ encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
	);
	if (result.status !== 0) return;
	return result.stdout.trim() || undefined;
}

/** Only an independent Check of another Work gets the address. */
export function checkLaneTestSignInEnv(
	item: { metadata?: { reviewStep?: unknown } | null },
	env: NodeJS.ProcessEnv = process.env,
	readKeychain: () => string | undefined = readKeychainAddress,
): NodeJS.ProcessEnv | undefined {
	if (item.metadata?.reviewStep !== "check") return;
	const address = env[TEST_SIGNIN_ENV]?.trim() || readKeychain();
	if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return;
	return { [TEST_SIGNIN_ENV]: address };
}
