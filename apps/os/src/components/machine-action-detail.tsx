import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { type MachineAction, machineDiffLines } from "@/lib/machine-activity";
import { errorMessage } from "@/lib/orpc-error";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { cn } from "@/lib/utils";
import type { MachineToolCallResult } from "./machine-tool-call-result";

/** Lines of a result shown before "Show more". */
const COMPACT_LINES = 12;

type Line = { sign: " " | "+" | "-"; text: string };

/** Monospace lines, cut after a dozen with the rest one click away. */
function Lines({ lines, label }: { lines: readonly Line[]; label: string }) {
	const [all, setAll] = useState(false);
	const hidden = all ? 0 : Math.max(0, lines.length - COMPACT_LINES);
	const shown = hidden ? lines.slice(0, COMPACT_LINES) : lines;
	const signed = lines.some((line) => line.sign !== " ");
	return (
		<div className="min-w-0">
			<Surface
				tier="well"
				render={
					// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling block must be reachable by keyboard
					<pre aria-label={label} tabIndex={0} />
				}
				className="m-0 max-h-96 overflow-auto px-2.5 py-2 font-mono text-kumo-default type-tedix-caption focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
			>
				{shown.map((line, index) => (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: lines are positional and never reorder
						key={index}
						data-diff={
							line.sign === "+"
								? "added"
								: line.sign === "-"
									? "removed"
									: undefined
						}
						className={cn(
							"block min-h-5 w-max min-w-full",
							line.sign === "+" && "bg-kumo-success-tint",
							line.sign === "-" && "bg-kumo-danger-tint",
						)}
					>
						{signed ? `${line.sign} ` : ""}
						{line.text}
					</span>
				))}
			</Surface>
			{hidden ? (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					onClick={() => setAll(true)}
				>
					Show more ({hidden} more line{hidden === 1 ? "" : "s"})
				</Button>
			) : null}
		</div>
	);
}

const plain = (text: string): Line[] =>
	text
		.replace(/\n$/, "")
		.split("\n")
		.map((line) => ({ sign: " " as const, text: line }));

export function MachineActionDetail({
	action,
	id,
	loadFull,
}: {
	action: MachineAction;
	id?: string;
	loadFull: (callId: string) => Promise<MachineToolCallResult>;
}) {
	const [full, setFull] = useState<MachineToolCallResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const text = sanitizeUntrustedText(full?.result ?? action.text);
	const error = full
		? full.error
			? sanitizeUntrustedText(full.error)
			: null
		: action.error;
	const waiting = full
		? full.status === "pending" || full.status === "claimed"
		: action.status === "waiting";
	const cut = action.cut && !full;
	const waitSeconds = Math.floor(
		(full?.queueWaitMs ?? action.queueWaitMs ?? 0) / 1_000,
	);
	const canLoad = Boolean(action.callId) && (cut || waiting);
	return (
		<div id={id} className="flex min-w-0 flex-col gap-1.5 pt-1 pb-2 pl-7">
			{action.kind === "command" && action.target ? (
				<Text tone="mono" className="m-0 whitespace-pre-wrap break-words">
					$ {action.target}
				</Text>
			) : null}
			{action.change && (action.change.removed || action.change.added) ? (
				<Lines
					lines={machineDiffLines(action.change)}
					label={action.kind === "write" ? "File content" : "Change"}
				/>
			) : null}
			{text ? (
				<Lines
					lines={plain(text)}
					label={action.kind === "command" ? "Command output" : "Result"}
				/>
			) : null}
			{action.exitCode !== null ? (
				<Text
					as="span"
					role="label"
					tone={action.exitCode === 0 ? "secondary" : "error"}
					data-slot="machine-action-exit"
				>
					Exit code {action.exitCode}
				</Text>
			) : null}
			{error ? (
				<Text
					role="label"
					tone="error"
					className="m-0 [overflow-wrap:anywhere]"
				>
					{error}
				</Text>
			) : null}
			{waitSeconds >= 1 ? (
				<Text role="label" tone="secondary" className="m-0">
					Waited {waitSeconds} s for the machine to pick up the call.
				</Text>
			) : null}
			{waiting ? (
				<Text role="label" tone="secondary" className="m-0">
					The machine has not answered yet.
				</Text>
			) : !text && !error && !action.change ? (
				<Text role="label" tone="secondary" className="m-0">
					No result text was kept for this action.
				</Text>
			) : null}
			{cut ? (
				<Text role="label" tone="secondary" className="m-0">
					This is the start of the result.
				</Text>
			) : null}
			{canLoad ? (
				<div>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						loading={loading}
						onClick={() => {
							if (!action.callId) return;
							setLoading(true);
							setLoadError(null);
							loadFull(action.callId)
								.then(setFull)
								.catch((cause) =>
									setLoadError(
										errorMessage(cause, "The full result could not be loaded."),
									),
								)
								.finally(() => setLoading(false));
						}}
					>
						{loading
							? "Loading…"
							: waiting
								? "Check for the result"
								: "Show full result"}
					</Button>
				</div>
			) : null}
			{loadError ? (
				<Text role="label" tone="error" className="m-0">
					{loadError}
				</Text>
			) : null}
		</div>
	);
}
