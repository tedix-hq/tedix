import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useChatPanelConnections } from "./chat-panel-connections";

type MachineRequest = Parameters<typeof osApi.machines.requestToolCall>[0];

async function callMachine(input: MachineRequest) {
	const signal = AbortSignal.timeout(90_000);
	const queued = await osApi.machines.requestToolCall(input, { signal });
	if (queued.approvalRequestId)
		throw new Error("This request needs approval on the computer.");
	while (!signal.aborted) {
		const call = await osApi.machines.readToolCall(
			{ callId: queued.callId },
			{ signal },
		);
		if (call.status === "done") return call;
		if (call.status === "failed" || call.status === "expired")
			throw new Error(
				call.error ?? "The computer did not complete the request.",
			);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
	}
	throw new Error(
		"The computer did not answer in time. The request may have run.",
	);
}

function MachineError({ error }: { error: unknown }) {
	return error ? (
		<p role="alert" className="type-tedix-caption text-kumo-danger">
			{sanitizeUntrustedText(
				errorMessage(error, "Couldn't confirm the computer's answer."),
			)}
		</p>
	) : null;
}

function MachineOutput({ label, output }: { label: string; output: string }) {
	return (
		<pre
			aria-label={label}
			className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-kumo-tint p-3 type-tedix-caption"
			tabIndex={0}
		>
			{sanitizeUntrustedText(output)}
		</pre>
	);
}

export function MachineViewApp({
	id,
	view,
}: {
	id: string;
	view: "terminal" | "device";
}) {
	const connections = useChatPanelConnections(null, true);
	const machines =
		view === "terminal" ? connections.terminals : connections.devices;
	const machine = machines.find(
		(candidate) => candidate.device?.deviceId === id,
	);
	if (view === "terminal")
		return (
			<Terminal
				key={id}
				machine={machine?.machineName}
				unavailable={connections.terminalReason}
			/>
		);
	if (!machine)
		return (
			<Text role="caption" tone="secondary">
				{connections.deviceReason}
			</Text>
		);
	return <Device machine={machine.machineName} version={machine.cliVersion} />;
}

function Device({
	machine,
	version,
}: {
	machine: string;
	version: string | null;
}) {
	const inspect = useMutation({
		mutationFn: () => callMachine({ machine, tool: "read_health", input: {} }),
	});
	return (
		<section className="grid gap-3">
			<Text as="h2" role="section">
				{sanitizeUntrustedText(machine)}
			</Text>
			<Text role="caption" tone="secondary">
				Connected Mac
				{version ? ` · Tedix CLI ${sanitizeUntrustedText(version)}` : ""}
			</Text>
			<Button
				variant="outline"
				disabled={inspect.isPending}
				onClick={() => inspect.mutate()}
			>
				{inspect.isPending
					? "Checking device…"
					: inspect.data
						? "Refresh device health"
						: "Inspect device health"}
			</Button>
			<MachineError error={inspect.error} />
			{inspect.data?.result ? (
				<MachineOutput label="Device health" output={inspect.data.result} />
			) : null}
		</section>
	);
}

type TerminalSession = {
	id: string;
	offset: number;
	output: string;
	ended: boolean;
};
type TerminalAction =
	| { type: "open" | "read" | "close" }
	| { type: "write"; input: { text: string } | { key: "ctrl_c" } };

/** Runner results have a header followed by literal terminal output. */
export function appendTerminalOutput(session: TerminalSession, report: string) {
	const divider = report.indexOf("\noutput:\n");
	const header = report.slice(0, divider);
	const offset = Number(/^next offset: (\d+)$/m.exec(header)?.[1]);
	if (divider < 0 || !Number.isSafeInteger(offset) || offset < session.offset)
		throw new Error("The computer returned an unreadable terminal result.");
	const output =
		offset === session.offset
			? ""
			: report.slice(divider + "\noutput:\n".length);
	return {
		...session,
		ended: /^status: ended /m.test(header),
		offset,
		output: (session.output + output).slice(-100_000),
	};
}

function Terminal({
	machine,
	unavailable,
}: {
	machine: string | undefined;
	unavailable: string;
}) {
	const [session, setSession] = useState<TerminalSession | null>(null);
	const [command, setCommand] = useState("");
	const operation = useMutation({
		mutationFn: async (action: TerminalAction) => {
			if (!machine) throw new Error(unavailable);
			if (action.type === "open") {
				const call = await callMachine({
					machine,
					tool: "terminal_open",
					input: {},
				});
				const opened = { id: call.callId, offset: 0, output: "", ended: false };
				setSession(opened);
				setSession(appendTerminalOutput(opened, call.result ?? ""));
				return;
			}
			if (!session) return;
			const terminal = session.id;
			if (action.type === "close") {
				await callMachine({
					machine,
					tool: "terminal_close",
					input: { terminal },
				});
				setSession(null);
				return;
			}
			if (action.type === "write") {
				await callMachine({
					machine,
					tool: "terminal_write",
					input: { terminal, ...action.input },
				});
				setCommand("");
			}
			const call = await callMachine({
				machine,
				tool: "terminal_read",
				input: {
					terminal,
					offset: session.offset,
					waitSeconds: action.type === "write" ? 1 : 0,
				},
			});
			setSession(appendTerminalOutput(session, call.result ?? ""));
		},
	});
	if (!machine)
		return (
			<Text role="caption" tone="secondary">
				{unavailable}
			</Text>
		);
	return (
		<section className="grid gap-3">
			<Text as="h2" role="section">
				{sanitizeUntrustedText(machine)}
			</Text>
			{session ? (
				<>
					<MachineOutput label="Terminal output" output={session.output} />
					{session.ended ? (
						<Text role="caption">The program ended.</Text>
					) : (
						<form
							className="flex gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (!operation.isPending && command.trim())
									operation.mutate({ type: "write", input: { text: command } });
							}}
						>
							<Input
								aria-label="Terminal command"
								value={command}
								onChange={(event) => setCommand(event.target.value)}
								disabled={operation.isPending}
								maxLength={3500}
								autoComplete="off"
							/>
							<Button
								type="submit"
								disabled={operation.isPending || !command.trim()}
							>
								Send
							</Button>
						</form>
					)}
					<div className="flex flex-wrap gap-2">
						<Button
							variant="outline"
							disabled={operation.isPending}
							onClick={() => operation.mutate({ type: "read" })}
						>
							Read output
						</Button>
						<Button
							variant="outline"
							disabled={operation.isPending || session.ended}
							onClick={() =>
								operation.mutate({ type: "write", input: { key: "ctrl_c" } })
							}
						>
							Interrupt
						</Button>
						<Button
							variant="outline"
							disabled={operation.isPending}
							onClick={() => operation.mutate({ type: "close" })}
						>
							End terminal
						</Button>
					</div>
				</>
			) : (
				<Button
					variant="outline"
					disabled={operation.isPending}
					onClick={() => operation.mutate({ type: "open" })}
				>
					Open my terminal
				</Button>
			)}
			{operation.isPending ? (
				<p role="status" className="type-tedix-caption">
					Waiting for the computer…
				</p>
			) : null}
			<MachineError error={operation.error} />
		</section>
	);
}
