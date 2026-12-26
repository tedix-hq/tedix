import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stripControlChars } from "./terminal";
import { workErrorDetails, workErrorPayload } from "./work-error";
import { WORK_EXIT_FAIL, type BoardError } from "./work-identity";

export interface WorkOutputContext {
	json: boolean;
	errorWorkItemId?: string;
	onJsonSuccess?: (value: unknown) => void;
}

export function fail(
	ctx: WorkOutputContext,
	error: BoardError,
	humanLine: string,
): number {
	const details = workErrorDetails(error, ctx.errorWorkItemId);
	if (ctx.json) {
		console.log(JSON.stringify(workErrorPayload(error, ctx.errorWorkItemId)));
	} else {
		// The reason is in the brackets; do not repeat the transport's prefix.
		const text = humanLine.replace(/MCP tool error: (?:[A-Z_]+: )?/, "");
		console.error(
			`[${stripControlChars(details.reason)}] ${stripControlChars(text)}`,
		);
		const currentVersion = error.data?.currentWorkItemVersion;
		if (error.code === "CONFLICT" && typeof currentVersion === "number") {
			const changes = Array.isArray(error.data?.changes)
				? error.data.changes.filter(isRecord).map((change) => {
						const fields = Array.isArray(change.changedFields)
							? change.changedFields
									.filter((field): field is string => typeof field === "string")
									.map(stripControlChars)
							: [];
						const eventType =
							typeof change.eventType === "string"
								? stripControlChars(change.eventType)
								: "Work changed";
						return fields.length
							? `${eventType} (${fields.join(", ")})`
							: eventType;
					})
				: [];
			console.error(
				`Current Work version: ${currentVersion}${
					changes.length ? `; changes: ${[...new Set(changes)].join("; ")}` : ""
				}`,
			);
		}
		if (
			!humanLine.includes("`tedix ") &&
			!humanLine.includes(" tedix work start ")
		)
			for (const command of details.nextCommands)
				console.error(`Next: ${stripControlChars(command)}`);
		if (details.hint) console.error(`Hint: ${stripControlChars(details.hint)}`);
	}
	return WORK_EXIT_FAIL;
}

export function ok(
	ctx: WorkOutputContext,
	value: unknown,
	render: () => void,
): number {
	if (ctx.json) {
		if (ctx.onJsonSuccess) ctx.onJsonSuccess(value);
		else console.log(JSON.stringify(value));
	} else render();
	return 0;
}
