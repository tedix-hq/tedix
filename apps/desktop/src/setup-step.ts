import { log } from "./log";
import { checkReach, reachWanted } from "./setup-reach";
import {
	cancelled,
	changed,
	safe,
	StepFailure,
	steps,
	stops,
	working,
} from "./setup-runtime";

/**
 * Runs one step: shows its latest output line while it works, then either
 * its result or the real reason it failed. Each step is logged.
 */
export async function step(
	key: string,
	work: (say: (line: string) => void, lines: string[]) => Promise<string>,
): Promise<void> {
	if (steps[key]?.working) return;
	const lines: string[] = [];
	const say = (line: string) => {
		if (/^https?:\/\//.test(line) && !key.startsWith("add:")) {
			steps[key] = { ...steps[key], address: line };
			return changed();
		}
		lines.push(safe(line));
		steps[key] = { ...steps[key], working: safe(line).slice(0, 200) };
		changed();
	};
	steps[key] = { working: "Starting…" };
	changed();
	log(`setup: ${key} started`);
	try {
		const done = await work(say, lines);
		const { leftOut } = steps[key] ?? {};
		steps[key] = { done, ...(leftOut ? { leftOut } : {}) };
		log(`setup: ${key} done (${done})`);
	} catch (error) {
		if (cancelled.delete(key)) {
			delete steps[key];
			delete stops[key];
			log(`setup: ${key} cancelled`);
			return changed();
		}
		const reason = safe(error instanceof Error ? error.message : String(error));
		const detail = error instanceof StepFailure ? safe(error.detail) : reason;
		const { address, approval, organization, leftOut } = steps[key] ?? {};
		steps[key] = {
			error: reason,
			details: [`Step: ${key}`, ...lines.slice(-40), detail].join("\n"),
			address,
			approval,
			organization,
			leftOut,
		};
		if (detail !== reason) log(`setup: ${key} said: ${detail}`);
		log(`setup: ${key} failed (${reason})`);
	}
	delete stops[key];
	changed();
	if (reachWanted && !working()) void checkReach();
}
