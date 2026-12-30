import { HarnessMark } from "@/assets/harness-marks";
import { sessionDestination } from "@tedix/api-contract/utils/session-destinations";
import { useEffect, useState } from "react";
import { Button, buttonVariants } from "./kumo/button";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
	SheetDescription,
	SheetBody,
} from "./kumo/sheet";
import { Surface } from "./kumo/surface";
import type { MachineAction } from "@/lib/machine-activity";
import type { ChatStep } from "@/lib/workspace-chat-state";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	readMachineToolCallResult,
	type MachineToolCallResult,
} from "./machine-tool-call-result";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

// A destination must be part of a structured receipt. Never scan prose,
// publish a session or treat arbitrary command output as a protocol.
export function jobDestination(result: string) {
	try {
		const receipt = JSON.parse(result.replace(/^Exit code \d+\r?\n/, ""));
		const provider = sessionDestination(receipt?.sessionUrl ?? receipt?.link);
		if (provider)
			return {
				...provider,
				reply: typeof receipt.reply === "string" ? receipt.reply : undefined,
			};
	} catch {
		/* Most commands return plain text. */
	}
}

type Job = Pick<
	MachineAction,
	"callId" | "kind" | "machine" | "target" | "error" | "text"
> & { status: string; title?: string };

export function workspaceJobs(steps: readonly ChatStep[]) {
	const jobs = new Map<string, Job>();
	for (const step of steps) {
		if (step.tool !== "machine.call" || step.status !== "ok" || !step.result)
			continue;
		try {
			const result = JSON.parse(step.result);
			if (
				!isRecord(result) ||
				typeof result.callId !== "string" ||
				!result.callId ||
				typeof result.machine !== "string" ||
				!["claimed", "pending"].includes(String(result.status)) ||
				(result.tool !== "run_command" && result.tool !== "run_review")
			)
				continue;
			const args = isRecord(step.input) ? step.input : {};
			const input = isRecord(args.input) ? args.input : {};
			jobs.set(result.callId, {
				callId: result.callId,
				kind: result.tool === "run_command" ? "command" : "other",
				machine: result.machine,
				status: String(result.status),
				text: "",
				error: null,
				target: typeof input.command === "string" ? input.command : "",
				title:
					typeof args.summaryLabel === "string" ? args.summaryLabel : undefined,
			});
		} catch {
			/* Partial step results cannot identify a job. */
		}
	}
	return jobs;
}

export function JobProgress({
	action,
	load = readMachineToolCallResult,
}: {
	action: Job;
	load?: (id: string) => Promise<MachineToolCallResult>;
}) {
	const [open, setOpen] = useState(false);
	const [receipt, setReceipt] = useState<MachineToolCallResult>();
	const [failed, setFailed] = useState(false);
	const [retry, setRetry] = useState(0);
	const id = action.callId;
	useEffect(() => {
		if (!id) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		let misses = 0;
		async function refresh(callId: string) {
			try {
				const next = await load(callId);
				if (cancelled) return;
				setReceipt(next);
				setFailed(false);
				misses = 0;
				if (next.status === "claimed" || next.status === "pending")
					timer = setTimeout(() => void refresh(callId), 5000);
			} catch {
				if (cancelled) return;
				setFailed(true);
				// One failed read must not freeze the card: 5 s, 10 s, up to a minute.
				timer = setTimeout(
					() => void refresh(callId),
					Math.min(5000 * 2 ** misses++, 60_000),
				);
			}
		}
		void refresh(id);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [id, load, retry]);
	const output = receipt?.result ?? action.text;
	const destination = jobDestination(output);
	const status = receipt?.status ?? action.status;
	const label = failed
		? "Status unavailable"
		: status === "claimed"
			? destination
				? "Running"
				: "Picked up"
			: status === "pending" || status === "waiting"
				? "Queued"
				: status === "expired"
					? "Expired"
					: status === "failed" ||
						  /^Exit code [1-9]|^Stopped|^Ended by signal/.test(output)
						? "Failed"
						: status === "done"
							? "Completed"
							: "Running";
	const title =
		action.title ||
		action.target
			.match(/(?:^|\s)--title\s+(?:'([^']+)'|"([^"]+)")/)
			?.slice(1)
			.find(Boolean) ||
		(action.kind === "command" ? "Background command" : "Background review");
	const harness =
		destination?.name === "Claude"
			? "claude-code"
			: destination?.name === "ChatGPT"
				? "codex"
				: destination?.name === "OpenCode"
					? "opencode"
					: null;
	const description = [label, action.machine].filter(Boolean).join(" · ");
	const link = destination ? (
		<a
			className={buttonVariants({ variant: "link", size: "sm" })}
			href={destination.href}
			target="_blank"
			rel="noopener noreferrer"
		>
			{harness && (
				<span className="inline-flex size-4">
					<HarnessMark harness={harness} />
				</span>
			)}
			Open in {destination.name}
		</a>
	) : null;
	return (
		<Surface
			tier="panel"
			className="my-2 flex max-w-[860px] flex-col gap-1 px-4 py-3"
			data-slot="job-progress"
		>
			<strong className="truncate">{title}</strong>
			<span role="status" className="text-kumo-subtle">
				{description}
			</span>
			<div className="flex flex-wrap items-center gap-2">
				<Button variant="outline" size="sm" onClick={() => setOpen(true)}>
					View progress
				</Button>
				{link}
			</div>
			<Sheet open={open} onOpenChange={setOpen}>
				<SheetContent>
					<SheetHeader>
						<SheetTitle>{title}</SheetTitle>
						<SheetDescription>{description}</SheetDescription>
					</SheetHeader>
					<SheetBody>
						{link}
						{failed ? (
							<Button onClick={() => setRetry((n) => n + 1)}>Try again</Button>
						) : null}
						<pre className="whitespace-pre-wrap break-words">
							{sanitizeUntrustedText(
								receipt?.error ||
									action.error ||
									destination?.reply ||
									(status === "claimed" && destination
										? "The session is open. Waiting for the final reply."
										: null) ||
									output ||
									(failed
										? "Could not read the latest status."
										: status === "claimed"
											? "The computer picked up the job. Waiting for output."
											: label),
							)}
						</pre>
					</SheetBody>
				</SheetContent>
			</Sheet>
		</Surface>
	);
}
