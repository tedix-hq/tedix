import { laneCommand } from "./lane-command";

/**
 * A sleeping Mac wakes in the dark (no display) every few minutes, and
 * background agents keep running then. A renewal in that window can freeze
 * after the issuer rotates the token but before we save its replacement.
 */
export async function inDarkWake(): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	const state = await laneCommand("/usr/bin/pmset", ["-g", "systemstate"], {
		encoding: "utf8",
		timeout: 2_000,
	});
	if (state.status !== 0 || /\bGraphics\b/.test(state.stdout)) return false;
	// A display that went dark on a Mac that cannot sleep also lacks Graphics.
	// The supervisor holds a sleep assertion, which only applies on AC power.
	const [assertions, power] = await Promise.all([
		laneCommand("/usr/bin/pmset", ["-g", "assertions"], {
			encoding: "utf8",
			timeout: 2_000,
		}),
		laneCommand("/usr/bin/pmset", ["-g", "ps"], {
			encoding: "utf8",
			timeout: 2_000,
		}),
	]);
	// A probe that failed or timed out under load proves nothing: like the
	// system-state read above, an unknown state is not a dark wake.
	if (assertions.status !== 0 || power.status !== 0) return false;
	const sleepPrevented =
		/^\s*PreventSystemSleep\s+[1-9]/m.test(assertions.stdout) &&
		/AC Power/.test(power.stdout);
	return !sleepPrevented;
}
