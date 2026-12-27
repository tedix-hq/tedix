import { laneCommand } from "./lane-command";

type Command = (
	command: string,
	args: string[],
	options: { encoding: "utf8"; timeout: number },
) => Promise<
	Pick<Awaited<ReturnType<typeof laneCommand>>, "status" | "stdout" | "error">
>;

/** `stdout` is absent when the probe failed; `failure` then says how. */
async function probe(run: Command, command: string, args: string[]) {
	const result = await run(command, args, { encoding: "utf8", timeout: 2_000 });
	return result.status === 0
		? { stdout: result.stdout }
		: {
				failure:
					result.error?.code === "ETIMEDOUT"
						? "timed out"
						: `failed (${result.error?.code ?? result.status ?? "no status"})`,
			};
}

const pmset = (run: Command, name: string) =>
	probe(run, "/usr/bin/pmset", ["-g", name]);

/** `darkWake` is undefined when a probe failed; `decidedBy` names the probe. */
async function readDarkWake(
	run: Command,
): Promise<{ darkWake: boolean | undefined; decidedBy: string }> {
	const state = await pmset(run, "systemstate");
	if (state.stdout === undefined)
		return { darkWake: undefined, decidedBy: `systemstate: ${state.failure}` };
	if (/\bGraphics\b/.test(state.stdout))
		return { darkWake: false, decidedBy: "systemstate: display on" };
	// A display that went dark on a Mac that cannot sleep also lacks Graphics.
	// The supervisor holds a sleep assertion, which only applies on AC power.
	const [assertions, power] = await Promise.all([
		pmset(run, "assertions"),
		pmset(run, "ps"),
	]);
	if (assertions.stdout === undefined)
		return {
			darkWake: undefined,
			decidedBy: `assertions: ${assertions.failure}`,
		};
	if (power.stdout === undefined)
		return { darkWake: undefined, decidedBy: `ps: ${power.failure}` };
	return /^\s*PreventSystemSleep\s+[1-9]/m.test(assertions.stdout) &&
		/AC Power/.test(power.stdout)
		? { darkWake: false, decidedBy: "assertions: sleep prevented on AC" }
		: { darkWake: true, decidedBy: "systemstate: display off" };
}

/**
 * A sleeping Mac wakes in the dark (no display) every few minutes, and
 * background agents keep running then. An unknown state is not a dark wake
 * here: lease heartbeats must continue on a busy Mac. A login renewal must not
 * take that chance; it uses `renewalSleepCheck`.
 */
export async function inDarkWake(): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	return (await readDarkWake(laneCommand)).darkWake === true;
}

/** Undefined when neither powerd nor the kernel's battery driver answered. */
async function onAcPower(run: Command): Promise<boolean | undefined> {
	const power = await pmset(run, "ps");
	if (power.stdout !== undefined) return /AC Power/.test(power.stdout);
	// A stuck powerd must not hold back renewals on AC for good.
	const battery = await probe(run, "/usr/sbin/ioreg", [
		"-r",
		"-c",
		"AppleSmartBattery",
		"-d",
		"1",
	]);
	if (battery.stdout === undefined) return undefined;
	// No battery at all is a desktop Mac.
	return (
		battery.stdout.trim() === "" ||
		/"ExternalConnected" = Yes/.test(battery.stdout)
	);
}

export interface RenewalSleepCheck {
	/** Do not send the refresh token now; try again later. */
	wait: boolean;
	/** The probe that gave the answer and what it said, for `renewals.log`. */
	decidedBy: string;
}

/**
 * Whether the Mac may sleep before a login renewal gets its reply. The issuer
 * rotates the token on receipt, so a lost reply costs the whole login. On
 * battery, only a readable, fully awake Mac may send.
 */
export async function renewalSleepCheck(
	run: Command = laneCommand,
	platform: NodeJS.Platform = process.platform,
): Promise<RenewalSleepCheck> {
	if (platform !== "darwin") return { wait: false, decidedBy: "not a Mac" };
	const [{ darkWake, decidedBy }, ac, lid] = await Promise.all([
		readDarkWake(run),
		onAcPower(run),
		probe(run, "/usr/sbin/ioreg", [
			"-r",
			"-k",
			"AppleClamshellState",
			"-d",
			"1",
		]),
	]);
	if (darkWake) return { wait: true, decidedBy };
	if (ac) return { wait: false, decidedBy };
	if (darkWake === undefined) return { wait: true, decidedBy };
	if (ac === undefined)
		return { wait: true, decidedBy: "ps: power source unreadable" };
	if (lid.stdout === undefined)
		return { wait: true, decidedBy: `lid: ${lid.failure}` };
	// The kernel clears CausesSleep while an external display is attached.
	if (
		/"AppleClamshellState" = Yes/.test(lid.stdout) &&
		!/"AppleClamshellCausesSleep" = No/.test(lid.stdout)
	)
		return { wait: true, decidedBy: "lid: closed on battery" };
	return { wait: false, decidedBy };
}
