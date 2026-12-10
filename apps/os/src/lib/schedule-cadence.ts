import { scheduleInWords } from "@/lib/skill-schedule-words";

/**
 * How often a schedule runs, in words, for the Schedules list. Stored cron
 * strings are in UTC, so a time of day is named as UTC. A cron that cannot be
 * described is shown as stored; no cron shows a dash.
 */
export function scheduleCadence(cron: string | null): string {
	const trimmed = cron?.trim();
	if (!trimmed) return "—";
	const words = scheduleInWords(trimmed, "UTC", { locale: "en-US" });
	if (!words.text) return trimmed;
	return words.zone === "local" ? `${words.text} UTC` : words.text;
}
