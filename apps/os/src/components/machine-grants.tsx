import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	MACHINE_GRANT_DEFAULT_MINUTES,
	MACHINE_GRANT_MAX_MINUTES,
	MACHINE_GRANT_WRITE_TOOLS,
	type MachineGrantTool,
	type MachineToolGrant,
} from "@tedix/api-contract/schemas/machine-grants";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { KumoSelect } from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useActiveTedis, useTediNames } from "@/lib/use-tedi-names";

const GRANT_TOOLS: { value: MachineGrantTool; label: string }[] = [
	{ value: "run_command", label: "Run a command" },
	{ value: MACHINE_GRANT_WRITE_TOOLS, label: "Every write tool" },
	{ value: "write_file", label: "Write files" },
	{ value: "edit_file", label: "Edit files" },
	{ value: "apply_patch", label: "Apply patches" },
	{ value: "open_workspace", label: "Open a workspace" },
	{ value: "list_folder", label: "List home folders" },
];

const DURATIONS = [
	{ value: String(MACHINE_GRANT_DEFAULT_MINUTES), label: "2 hours" },
	{ value: "480", label: "8 hours" },
	{ value: "1440", label: "24 hours" },
	{ value: String(7 * 1440), label: "7 days" },
	{ value: String(MACHINE_GRANT_MAX_MINUTES), label: "30 days" },
];

function GrantRow({
	grant,
	tediName,
}: {
	grant: MachineToolGrant;
	tediName: string;
}) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const revoke = useMutation({
		mutationFn: () => osApi.machines.revokeGrant({ grantId: grant.grantId }),
		onSuccess: () => setConfirming(false),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.machines.listGrants.key(),
			}),
	});
	return (
		<li className="flex min-w-0 items-start gap-2 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
			<span className="grid min-w-0 flex-1 gap-0.5">
				<span className="break-words font-mono text-kumo-default type-tedix-control">
					{grant.rule}
				</span>
				<Text as="span" role="label" tone="secondary">
					{tediName} on {grant.machine} · ends{" "}
					<time
						dateTime={grant.expiresAt}
						title={absoluteTime(grant.expiresAt)}
					>
						{relativeTime(grant.expiresAt)}
					</time>
				</Text>
			</span>
			<Button
				size="sm"
				variant="secondary"
				aria-label={`Revoke ${grant.rule} for ${tediName} on ${grant.machine}`}
				onClick={() => {
					revoke.reset();
					setConfirming(true);
				}}
			>
				Revoke
			</Button>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Revoke ${grant.rule}?`}
				description={`${tediName} will no longer be able to use ${grant.rule} on ${grant.machine} without asking.`}
				confirmLabel="Revoke"
				pendingLabel="Revoking…"
				retryLabel="Try again"
				destructive
				isPending={revoke.isPending}
				error={revoke.error}
				onConfirm={() => revoke.mutate()}
			/>
		</li>
	);
}

function NewGrantForm({
	machine,
	tediId,
	machines,
}: {
	machine?: string;
	tediId?: string;
	machines: string[];
}) {
	const queryClient = useQueryClient();
	const tedis = useActiveTedis();
	const [machineChoice, setMachineChoice] = useState(machine ?? "");
	const [tediChoice, setTediChoice] = useState(tediId ?? "");
	const [tool, setTool] = useState<MachineGrantTool>("run_command");
	const [command, setCommand] = useState("");
	const [minutes, setMinutes] = useState(String(MACHINE_GRANT_DEFAULT_MINUTES));
	const commands = command
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const create = useMutation({
		mutationFn: () =>
			osApi.machines.createGrant({
				machine: machineChoice,
				tediId: tediChoice,
				tool,
				...(tool === "run_command" && commands.length > 0 ? { commands } : {}),
				durationMinutes: Number(minutes),
			}),
		onSuccess: () => setCommand(""),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.machines.listGrants.key(),
			}),
	});
	return (
		<form
			className="grid gap-2 px-4 py-3"
			onSubmit={(event) => {
				event.preventDefault();
				create.mutate();
			}}
		>
			<div className="grid gap-2 sm:grid-cols-2">
				{machine === undefined ? (
					<KumoSelect<string>
						label="Machine"
						items={machines.map((name) => ({ value: name, label: name }))}
						value={machineChoice || null}
						placeholder="Choose a machine"
						onValueChange={(next) => setMachineChoice(next ?? "")}
					/>
				) : null}
				{tediId === undefined ? (
					<KumoSelect<string>
						label="Tedi"
						items={tedis.map((tedi) => ({ value: tedi.id, label: tedi.name }))}
						value={tediChoice || null}
						placeholder="Choose a tedi"
						onValueChange={(next) => setTediChoice(next ?? "")}
					/>
				) : null}
				<KumoSelect<MachineGrantTool>
					label="Tool"
					items={GRANT_TOOLS}
					value={tool}
					onValueChange={(next) => setTool(next ?? "run_command")}
				/>
				<KumoSelect<string>
					label="For"
					items={DURATIONS}
					value={minutes}
					onValueChange={(next) =>
						setMinutes(next ?? String(MACHINE_GRANT_DEFAULT_MINUTES))
					}
				/>
			</div>
			{tool === "run_command" ? (
				<Textarea
					aria-label="Commands, one per line"
					placeholder={"git status:*\ngh:*"}
					value={command}
					onChange={(event) => setCommand(event.target.value)}
				/>
			) : null}
			<Text as="span" role="label" tone="secondary">
				One command per line. `git status` allows only that command; `git
				status:*` also allows arguments after it. Leave it empty to allow any
				command.
			</Text>
			{create.error ? (
				<Text as="span" role="label" tone="error">
					{errorMessage(create.error)}
				</Text>
			) : null}
			<div>
				<Button
					size="sm"
					type="submit"
					loading={create.isPending}
					disabled={!machineChoice || !tediChoice}
				>
					Grant
				</Button>
			</div>
		</form>
	);
}

/**
 * Standing grants that let a tedi use a tool on a machine without asking
 * each time. Narrow it to one machine (Desktop's "This Mac") or one tedi.
 */
export function MachineGrantsPanel({
	machine,
	tediId,
}: {
	machine?: string;
	tediId?: string;
}) {
	const names = useTediNames();
	const grants = useQuery(
		osQuery.machines.listGrants.queryOptions({
			input: {
				...(machine ? { machine } : {}),
				...(tediId ? { tediId } : {}),
			},
		}),
	);
	const machines = useQuery({
		...osQuery.machines.list.queryOptions(),
		enabled: machine === undefined,
	});
	return (
		<Surface className="grid gap-0 overflow-hidden">
			<div className="grid gap-0.5 border-b border-kumo-hairline px-4 py-3">
				<Text as="h3" role="section">
					Machine grants
				</Text>
				<Text as="span" role="label" tone="secondary">
					Let a tedi use one tool on your computer for a while, without a chat
					with you or an approval each time. Only the computer's owner can
					grant; you can revoke a grant at any time.
				</Text>
			</div>
			{grants.isPending ? (
				<div className="px-4 py-2.5">
					<ListSkeleton rows={2} rowClassName="h-10" />
				</div>
			) : grants.isError ? (
				<LoadError
					title="Machine grants are unavailable"
					error={grants.error}
					onRetry={() => void grants.refetch()}
					retrying={grants.isFetching}
				/>
			) : grants.data.grants.length === 0 ? (
				<Text className="px-4 py-2.5" role="label" tone="secondary">
					No active grants.
				</Text>
			) : (
				<ul className="grid">
					{grants.data.grants.map((grant) => (
						<GrantRow
							key={grant.grantId}
							grant={grant}
							tediName={names[grant.tediId] ?? "A tedi"}
						/>
					))}
				</ul>
			)}
			<NewGrantForm
				machine={machine}
				tediId={tediId}
				machines={(machines.data?.machines ?? []).map(
					(entry) => entry.machineName,
				)}
			/>
		</Surface>
	);
}
