import {
	formatWorkbookDuration,
	workbookDurationInputSerial,
} from "@tedix/api-contract/utils/workbook-number-format";

const MINUTES_PER_DAY = 1440;

export function clockMinutes(value: unknown): number {
	if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))
		throw new Error("invalid");
	return Math.round(workbookDurationInputSerial(value)! * MINUTES_PER_DAY);
}

export function formatMinutes(minutes: number): string {
	return formatWorkbookDuration(minutes / MINUTES_PER_DAY);
}
