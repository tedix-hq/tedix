import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { join } from "node:path";

const launcher = "/usr/bin/sandbox-exec";
const unavailable =
	"Runner does not support checkout isolation (requires a working macOS sandbox-exec)";

// Avoid broader system roots, which on macOS include the owner's data volume.
const policy = `
(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow file-read*
  (literal "/" "/dev/null" "/dev/urandom")
  (subpath (param "CHECKOUT"))
  (subpath "/bin" "/usr/bin" "/usr/lib" "/usr/libexec" "/usr/share"
           "/System/Library" "/Library/Developer/CommandLineTools"
           "/System/Volumes/Preboot/Cryptexes/OS"))
(allow file-write* (subpath (param "CHECKOUT")) (literal "/dev/null"))
(deny file-write* (subpath (param "GIT_ENTRY")))
(deny network*)
`;

export async function checkoutCommandIsolation(checkout: string) {
	if (process.platform !== "darwin") throw new Error(unavailable);
	await access(launcher, constants.X_OK).catch(() => {
		throw new Error(unavailable);
	});
	const gitEntry = join(checkout, ".git");
	const git = await lstat(gitEntry).catch(() => undefined);
	if (!git?.isDirectory() && !git?.isFile())
		throw new Error(
			"Checkout isolation requires an approved Git checkout root",
		);
	return {
		launcher,
		args: [
			"-D",
			`CHECKOUT=${checkout}`,
			"-D",
			`GIT_ENTRY=${gitEntry}`,
			"-p",
			policy,
		],
		env: {
			HOME: checkout,
			PATH: "/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin",
			TMPDIR: checkout,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_OPTIONAL_LOCKS: "0",
			TEDIX_ASSIGNED_CHECKOUT: checkout,
		} as NodeJS.ProcessEnv,
	};
}

export function checkoutCommandScript(command: string) {
	// This check runs after the kernel applies the policy and before the
	// requested command. Close the proof pipe before running the request.
	return `if [ "$(pwd -P)" != "$TEDIX_ASSIGNED_CHECKOUT" ]; then exit 125; fi
printf '%s\\n' "$TEDIX_ASSIGNED_CHECKOUT" >&3 || exit 125
exec 3>&-
${command}`;
}

export function verifyCheckoutCommandStart(
	checkout: string,
	startedIn?: string,
) {
	if (startedIn !== checkout)
		throw new Error(`${unavailable} or could not verify the assigned checkout`);
}
