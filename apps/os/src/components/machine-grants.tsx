import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	MACHINE_GRANT_DEFAULT_MINUTES,
	MACHINE_GRANT_MAX_MINUTES,
	MACHINE_GRANT_WRITE_TOOLS,
	machinePermissionProfiles,
	type MachineGrantTool,
	type MachineToolGrant,
} from "@tedix/api-contract/schemas/machine-grants";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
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
	members,
}: {
	grant: MachineToolGrant;
	tediName: string;
	members?: MachineToolGrant[];
}) {
	const label = members
		? (machinePermissionProfiles.find(
				(profile) => profile.revision === grant.profileRevision,
			)?.name ?? grant.profileRevision)
		: grant.rule;
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const revoke = useMutation({
		mutationFn: () =>
			osApi.machines.revokeGrant({
				grantId: grant.grantId,
				entireAssignment: !!members,
			}),
		onSuccess: () => setConfirming(false),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.machines.listGrants.key(),
			}),
	});
	return (
		<li className="flex min-w-0 items-start gap-2 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
			<div className="grid min-w-0 flex-1 gap-0.5">
				<span className="break-words font-mono text-kumo-default type-tedix-control">
					{label}
				</span>
				{members && (
					<details>
						<summary>Review or remove permissions</summary>
						<ul>
							{members.map((member) => (
								<GrantRow
									key={member.grantId}
									grant={member}
									tediName={tediName}
								/>
							))}
						</ul>
					</details>
				)}
				<Text as="span" role="label" tone="secondary">
					{tediName} on {grant.machine} · ends{" "}
					<time
						dateTime={grant.expiresAt}
						title={absoluteTime(grant.expiresAt)}
					>
						{relativeTime(grant.expiresAt)}
					</time>
				</Text>
			</div>
			<Button
				size="sm"
				variant="secondary"
				aria-label={`Revoke ${label} for ${tediName} on ${grant.machine}`}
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
				title={`Revoke ${label}?`}
				description={`Remove ${members ? "this profile assignment" : "this permission"} for ${tediName} on ${grant.machine}. Other grants stay active.`}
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
	const [machineChoice, setMachineChoice] = useState("");
	const [tediChoice, setTediChoice] = useState("");
	const [tool, setTool] = useState<MachineGrantTool>("run_command");
	const [revision, setRevision] = useState(
		machinePermissionProfiles[0]!.revision,
	);
	const profile = machinePermissionProfiles.find(
		(entry) => entry.revision === revision,
	);
	const [excluded, setExcluded] = useState<string[]>([]);
	const [folder, setFolder] = useState("");
	const selectedRules = profile?.rules
		.map((rule) => rule.command ?? rule.tool)
		.filter((rule) => !excluded.includes(rule));
	const [command, setCommand] = useState("");
	const [minutes, setMinutes] = useState(String(MACHINE_GRANT_DEFAULT_MINUTES));
	const commands = command
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const create = useMutation({
		mutationFn: () =>
			osApi.machines.createGrant({
				machine: machine ?? machineChoice,
				tediId: tediId ?? tediChoice,
				...(profile
					? {
							profileRevision: profile.revision,
							selectedRules,
							...(folder.trim() ? { folder: folder.trim() } : {}),
						}
					: {
							tool,
							...(tool === "run_command" && commands.length > 0
								? { commands }
								: {}),
						}),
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
				<KumoSelect<string>
					label="Permission profile"
					value={revision}
					items={[
						...machinePermissionProfiles.map((entry) => ({
							value: entry.revision,
							label: entry.name,
						})),
						{ value: "individual", label: "Individual tool" },
					]}
					onValueChange={(value) => {
						if (value) {
							setRevision(value);
							setExcluded([]);
						}
					}}
				/>
				{!profile && (
					<KumoSelect<MachineGrantTool>
						label="Tool"
						items={GRANT_TOOLS}
						value={tool}
						onValueChange={(next) => setTool(next ?? "run_command")}
					/>
				)}
				<KumoSelect<string>
					label="For"
					items={DURATIONS}
					value={minutes}
					onValueChange={(next) =>
						setMinutes(next ?? String(MACHINE_GRANT_DEFAULT_MINUTES))
					}
				/>
			</div>
			{profile && (
				<>
					{profile.rules.map((rule) => {
						const key = rule.command ?? rule.tool;
						return (
							<Checkbox
								key={key}
								label={key}
								checked={!excluded.includes(key)}
								onCheckedChange={(checked) =>
									setExcluded((current) =>
										checked
											? current.filter((value) => value !== key)
											: [...current, key],
									)
								}
							/>
						);
					})}
					<Input
						label={
							profile.requiresFolder
								? "Approved folder name"
								: "Approved folder name (optional)"
						}
						value={folder}
						onChange={(event) => setFolder(event.target.value)}
						required={profile.requiresFolder}
					/>
				</>
			)}
			{!profile && tool === "run_command" ? (
				<>
					<Textarea
						aria-label="Commands, one per line"
						placeholder={"git status:*\ngh:*"}
						value={command}
						onChange={(event) => setCommand(event.target.value)}
					/>
					<Text as="span" role="label" tone="secondary">
						One command per line. `git status` allows only that command; `git
						status:*` also allows arguments after it. Leave it empty to allow
						any command.
					</Text>
				</>
			) : null}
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
					disabled={
						!(machine ?? machineChoice) ||
						!(tediId ?? tediChoice) ||
						(profile !== undefined && !selectedRules?.length) ||
						(profile?.requiresFolder && !folder.trim())
					}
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
					Choose a tedi and the checks or tools it can use on your computer.
					Only the computer’s owner can grant access. Each grant ends
					automatically or you can revoke it early.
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
					{Array.from(
						Map.groupBy(
							grants.data.grants,
							(grant) => grant.assignmentId ?? grant.grantId,
						),
						([id, members]) => {
							const grant = members[0]!;
							return (
								<GrantRow
									key={id}
									grant={grant}
									members={grant.assignmentId ? members : undefined}
									tediName={names[grant.tediId] ?? "A tedi"}
								/>
							);
						},
					)}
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
