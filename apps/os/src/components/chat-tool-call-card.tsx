import type { ToolCallState } from "./chat-tool-call-state";
import {
	describeToolCall,
	explainToolRefusal,
} from "@/lib/chat-tool-descriptions";
import { CaretRight, Check, Warning, Wrench } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { formatDurationMs } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { cn } from "@/lib/utils";

export {
	compactPreview,
	mergeToolEvents,
	pruneDepartedRunFrames,
	sortToolStates,
	TOOL_EVENT_KINDS,
	type ToolCallState,
} from "./chat-tool-call-state";

/** Raw text longer than this folds behind "Show raw output". */
const RAW_FOLD_LENGTH = 80;

const TOOL_STATUS_LABEL: Record<ToolCallState["status"], string> = {
	running: "Running",
	completed: "Done",
	failed: "Didn't finish",
};

/** One raw value inside a tool row's details, long text folded. */
function RawValue({ label, value }: { label: string; value: string }) {
	const [full, setFull] = useState(false);
	const text = sanitizeUntrustedText(value);
	const folded = !full && text.length > RAW_FOLD_LENGTH;
	return (
		<div className="grid min-w-0 gap-0.5">
			<Text as="span" role="caption" tone="secondary">
				{label}
			</Text>
			<Text
				as="span"
				role="caption"
				tone="mono-secondary"
				className="break-all"
			>
				{folded ? `${text.slice(0, RAW_FOLD_LENGTH - 1)}…` : text}
			</Text>
			{folded ? (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					className="w-fit"
					onClick={() => setFull(true)}
				>
					Show raw output
				</Button>
			) : null}
		</div>
	);
}

/**
 * One tool call as a plain-English row. The protocol name, app, input,
 * output and error stay behind the row's own "Details", closed by default.
 * Identity is `toolCallId`, so key the list on it.
 */
export function ToolCallCard({ tool }: { tool: ToolCallState }) {
	const name = sanitizeUntrustedText(tool.name).trim();
	const raw = [
		{ label: "Tool", value: name },
		tool.appSlug ? { label: "App", value: tool.appSlug } : null,
		tool.argsPreview ? { label: "Input", value: tool.argsPreview } : null,
		tool.status === "completed" && tool.resultPreview
			? { label: "Output", value: tool.resultPreview }
			: null,
		tool.status === "failed" && tool.errorPreview
			? { label: "Error", value: tool.errorPreview }
			: null,
	].filter((entry): entry is { label: string; value: string } => !!entry);
	const refusal =
		tool.status === "failed" ? explainToolRefusal(tool.errorPreview) : null;
	return (
		<li
			data-slot="tool-call-card"
			data-tool-status={tool.status}
			className="flex w-full min-w-0 justify-start"
		>
			<Collapsible className="flex min-w-0 max-w-full flex-1 flex-col px-1.5 py-0.5 text-kumo-subtle">
				<span className="flex min-w-0 items-center gap-2">
					{/* Decorative: the status text beside it names the state. */}
					<span
						aria-hidden="true"
						className="flex size-5 shrink-0 items-center justify-center"
					>
						{tool.status === "running" ? (
							<Loader size={13} />
						) : tool.status === "failed" ? (
							<Warning size={13} />
						) : (
							<Check size={13} />
						)}
					</span>
					<Text as="span" truncate className="min-w-0 flex-1">
						{name ? describeToolCall(name) : "Tool action"}
					</Text>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="shrink-0 tabular-nums"
					>
						{TOOL_STATUS_LABEL[tool.status]}
						{tool.durationMs !== null
							? ` · ${formatDurationMs(tool.durationMs)}`
							: ""}
					</Text>
					<CollapsibleTrigger
						data-slot="tool-call-details-toggle"
						className="min-h-6 shrink-0 px-1 py-0"
					>
						<Text as="span" role="caption" tone="secondary">
							Details
						</Text>
					</CollapsibleTrigger>
				</span>
				{refusal ? (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="py-0.5 pl-7"
						data-slot="tool-call-refusal"
					>
						{refusal.reason} {refusal.nextStep}
					</Text>
				) : null}
				<CollapsibleContent>
					<div className="grid min-w-0 gap-1.5 py-1 pl-7">
						{raw.map((entry) => (
							<RawValue
								key={entry.label}
								label={entry.label}
								value={entry.value}
							/>
						))}
					</div>
				</CollapsibleContent>
			</Collapsible>
		</li>
	);
}

/** "Used 3 tools · 1 didn't finish" — never a protocol name or an error. */
function workTraceLabel(tools: readonly ToolCallState[]): string {
	const count = tools.length;
	const noun = `tool${count === 1 ? "" : "s"}`;
	const running = tools.some((tool) => tool.status === "running");
	const failed = tools.filter((tool) => tool.status === "failed").length;
	const head = running ? `Using ${count} ${noun}…` : `Used ${count} ${noun}`;
	return failed ? `${head} · ${failed} didn't finish` : head;
}

/**
 * All of a reply's tool calls behind one quiet line. Only the person opens
 * it: not a running call, not a failure.
 */
export function WorkTraceCard({ tools }: { tools: readonly ToolCallState[] }) {
	const [open, setOpen] = useState(false);
	const running = tools.some((tool) => tool.status === "running");
	return (
		<li
			data-slot="work-trace-card"
			className="flex w-full min-w-0 justify-start"
		>
			<Collapsible
				open={open}
				onOpenChange={setOpen}
				className="min-w-0 max-w-full"
			>
				<CollapsibleTrigger className="min-h-7 gap-1.5 px-1.5 py-0.5">
					{running ? (
						<Loader size={13} aria-hidden />
					) : (
						<Wrench size={13} aria-hidden />
					)}
					<Text as="span" role="label" tone="secondary" truncate>
						{workTraceLabel(tools)}
					</Text>
					<CaretRight
						size={12}
						className={cn(
							"shrink-0 transition-transform motion-reduce:transition-none",
							open && "rotate-90",
						)}
						aria-hidden
					/>
				</CollapsibleTrigger>
				<CollapsibleContent>
					<ul
						aria-label="Tools used"
						className="m-0 ml-3 grid list-none gap-0.5 border-kumo-hairline border-l p-0 pl-1.5"
					>
						{tools.map((tool) => (
							<ToolCallCard key={tool.toolCallId} tool={tool} />
						))}
					</ul>
				</CollapsibleContent>
			</Collapsible>
		</li>
	);
}
