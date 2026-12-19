import * as z from "zod";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	ListMachinesResultSchema,
	type Machine,
} from "@tedix/api-contract/schemas/machines";
import {
	ListMachineToolCallsResultSchema,
	MachineToolCallSchema,
	type ListedMachineToolCall,
	type MachineToolCall,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

export function machinesUsage(): string {
	return `tedix machines list [--json]
tedix machines calls [machine] [--limit <n>] [--cursor <at>,<id>] [--json]
tedix machines call <call-id> [--json]

See the organization's machines and the tool calls members and agents asked them to make.
list prints each machine's name, whether it is online, the agents its runners start, the
machine tools it accepts, its CLI version and when it last reported in.
calls lists the most recent calls first (the last 24 hours, reads included), with each call's
status and the command, file path or text it carried; --limit takes 1 to 100 and
--cursor continues from the value a full page prints.
call prints one call's state, result and error. Only the one who queued a call, or an
organization admin, may read it. calls needs an owner or admin login.`;
}

export interface MachinesCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
	limit?: number;
	cursor?: string;
}

async function call<T>(
	ctx: NativeToolContext,
	tool: string,
	input: Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	const raw = await callConfiguredNativeTool(ctx, `tedis.${tool}`, input);
	// A call's own `result` field would read as a Code Mode envelope below.
	const direct = schema.safeParse(raw);
	if (direct.success) return direct.data;
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseServerResponse(
		schema,
		normalized.value,
		`The machines.${tool} response`,
	);
}

const clean = (value: string) => stripControlChars(value);

const PREVIEW_CHARS = 60;

function oneLine(text: string, max: number): string {
	const flat = clean(text).replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The part of a call's input a person recognizes: its command, path or first text. */
function inputPreview(input: ListedMachineToolCall["input"]): string {
	const preferred = ["command", "path"]
		.map((key) => input[key])
		.find((value) => typeof value === "string");
	const text =
		preferred ??
		Object.values(input).find((value) => typeof value === "string") ??
		"";
	return oneLine(String(text), PREVIEW_CHARS);
}

export function formatMachine(machine: Machine): string[] {
	const list = (items: string[]) =>
		items.length ? items.map(clean).join(", ") : "none";
	return [
		`${clean(machine.machineName)}  ${machine.online ? "online" : "offline"}`,
		`  agents: ${list(machine.executors)}`,
		`  machine tools: ${list(machine.machineTools)}`,
		`  CLI version: ${machine.cliVersion ? clean(machine.cliVersion) : "unknown"}`,
		`  last seen: ${machine.lastSeenAt}`,
	];
}

export function formatMachineList(
	result: z.infer<typeof ListMachinesResultSchema>,
): string[] {
	if (!result.machines.length)
		return ["No machines report to this organization"];
	return result.machines.flatMap(formatMachine);
}

export function formatCallLine(call: ListedMachineToolCall): string {
	const preview = inputPreview(call.input);
	return `${call.callId}  ${call.createdAt}  ${call.status}  ${clean(call.machine)}  ${call.tool}${preview ? `  ${preview}` : ""}`;
}

export function formatCallList(
	result: z.infer<typeof ListMachineToolCallsResultSchema>,
): string[] {
	const lines = [
		`${result.calls.length} calls from ${result.from} to ${result.until}${result.nextCursor ? " (more available; continue with --cursor)" : ""}`,
		...result.calls.map(formatCallLine),
	];
	if (result.nextCursor)
		lines.push(
			`next: --cursor ${result.nextCursor.at},${result.nextCursor.id}`,
		);
	return lines;
}

export function formatCall(call: MachineToolCall): string[] {
	const lines = [
		`${call.callId}  ${call.status}  ${clean(call.machine)}  ${call.tool}`,
		`  created: ${call.createdAt}`,
	];
	if (call.queueWaitMs !== undefined)
		lines.push(`  queue wait: ${call.queueWaitMs} ms`);
	if (call.finishedAt) lines.push(`  finished: ${call.finishedAt}`);
	if (call.error) lines.push(`  error: ${clean(call.error)}`);
	if (call.result !== undefined)
		lines.push(
			"  result:",
			...clean(call.result)
				.split("\n")
				.map((l) => `    ${l}`),
		);
	return lines;
}

function parseCursor(text: string): { at: string; id: string } {
	const comma = text.indexOf(",");
	if (comma < 1)
		throw new Error("--cursor must be <at>,<id>, as calls prints it");
	return { at: text.slice(0, comma), id: text.slice(comma + 1) };
}

function isScopeDenied(error: unknown): boolean {
	if (isRecord(error) && (error.status === 401 || error.status === 403))
		return true;
	if (isRecord(error) && error.code === "FORBIDDEN") return true;
	return /is not authorized for this login|this login (is missing|does not grant)/.test(
		errorText(error),
	);
}

export async function runMachinesCommand(
	ctx: MachinesCommandContext,
): Promise<number> {
	const args = [...ctx.positionals];
	const verb = args.shift();
	try {
		if (verb === "list") {
			if (args.length) throw new Error(machinesUsage());
			const result = await call(
				ctx,
				"list_machines",
				{},
				ListMachinesResultSchema,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else for (const line of formatMachineList(result)) console.log(line);
			return 0;
		}
		if (verb === "calls") {
			const machine = args.shift();
			if (args.length) throw new Error(machinesUsage());
			if (ctx.limit !== undefined && !(ctx.limit >= 1 && ctx.limit <= 100))
				throw new Error("--limit must be 1 to 100");
			const result = await call(
				ctx,
				"list_machine_tool_calls",
				{
					...(machine ? { machine } : {}),
					writesOnly: false,
					order: "newest",
					...(ctx.limit !== undefined ? { limit: ctx.limit } : {}),
					...(ctx.cursor ? { cursor: parseCursor(ctx.cursor) } : {}),
				},
				ListMachineToolCallsResultSchema,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else for (const line of formatCallList(result)) console.log(line);
			return 0;
		}
		if (verb === "call") {
			const id = args.shift();
			if (!id || args.length) throw new Error(machinesUsage());
			if (!z.uuid().safeParse(id).success)
				throw new Error(`"${id}" is not a call ID (a UUID)`);
			const result = await call(
				ctx,
				"read_machine_tool_call",
				{ callId: id },
				MachineToolCallSchema,
			);
			if (ctx.json) console.log(JSON.stringify(result, null, 2));
			else for (const line of formatCall(result)) console.log(line);
			return 0;
		}
		throw new Error(machinesUsage());
	} catch (error) {
		const detail = errorText(error);
		console.error(
			isScopeDenied(error)
				? `Permission denied: tedix machines ${verb} needs a login the organization allows to use machines (calls: owner or admin). Sign in with one: tedix login --workspace ${ctx.workspace}\nDetail: ${detail}`
				: detail,
		);
		return 2;
	}
}
