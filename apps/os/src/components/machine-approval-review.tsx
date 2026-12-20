import {
	machineGrantCommandParts,
	machinePermissionProfiles,
} from "@tedix/api-contract/schemas/machine-grants";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";

const sensitiveKey =
	/(?:password|secret|token|authorization|credential|api[_-]?key|private[_-]?key|cookie)/i;

/** Preserve useful arguments while never rendering values in credential fields. */
export function redactMachineApproval(
	value: unknown,
	key = "",
	depth = 0,
): unknown {
	if (sensitiveKey.test(key)) return "[redacted]";
	if (depth > 12) return "[too deeply nested to display]";
	if (typeof value === "string")
		return containsCardSecret(value) ? "[redacted]" : value;
	if (Array.isArray(value))
		return value.map((item) => redactMachineApproval(item, "", depth + 1));
	if (isRecord(value))
		return Object.fromEntries(
			Object.entries(value).map(([name, child]) => [
				name,
				redactMachineApproval(child, name, depth + 1),
			]),
		);
	return value;
}
export function machineApprovalData(payload: unknown) {
	if (
		isRecord(payload) &&
		payload.kind === "home_machine_write" &&
		isRecord(payload.call)
	) {
		const { machine, tool } = payload.call;
		const toolName = typeof tool === "string" ? tool : "Unknown";
		return {
			principal: typeof machine === "string" ? machine : "Unknown",
			tool: toolName,
			operation: toolName.replaceAll("_", " "),
			risk: "machine write",
			args: redactMachineApproval(payload.call.input),
		};
	}
	if (!isRecord(payload) || payload.kind !== "mcp_machine_tool_call")
		return null;
	const descriptor = isRecord(payload.descriptor) ? payload.descriptor : {};
	const mount = isRecord(descriptor.mount) ? descriptor.mount : {};
	return {
		principal:
			typeof payload.principalId === "string" ? payload.principalId : "Unknown",
		tool:
			typeof mount.sourceToolId === "string" ? mount.sourceToolId : "Unknown",
		operation:
			typeof mount.endpoint === "string"
				? mount.endpoint
				: typeof mount.upstreamOperation === "string"
					? mount.upstreamOperation
					: "Unknown",
		risk: typeof payload.riskTier === "string" ? payload.riskTier : "Unknown",
		args: redactMachineApproval(payload.args ?? {}),
	};
}
function fileTargets(value: unknown) {
	const args = isRecord(value) ? value : {};
	return [
		"path",
		"filePath",
		"paths",
		"filePaths",
		"sourcePath",
		"destinationPath",
	].flatMap((key) => {
		const value = args[key];
		const entries = Array.isArray(value) ? value : [value];
		return entries.filter(
			(part): part is string => typeof part === "string" && part.length > 0,
		);
	});
}
export function exactFileQuestion(payload: unknown) {
	const data = machineApprovalData(payload);
	if (!data || !isRecord(data.args)) return null;
	const verbs: Record<string, string> = {
		read_file: "Read",
		read_files: "Read",
		artifact_read_file: "Read",
		delete_file: "Delete",
		delete_files: "Delete",
	};
	const verb = Object.hasOwn(verbs, data.tool) ? verbs[data.tool] : undefined;
	if (!verb) return null;
	const keys = Object.keys(data.args);
	if (
		keys.length !== 1 ||
		!["path", "paths", "filePath", "filePaths"].includes(keys[0]!)
	)
		return null;
	const raw = data.args[keys[0]!];
	const names = Array.isArray(raw) ? raw : [raw];
	if (
		!names.length ||
		!names.every(
			(value) =>
				typeof value === "string" &&
				value.trim() &&
				!value.split(/[\\/]/).some((part) => part === "." || part === "..") &&
				value !== "[redacted]" &&
				!/[?*{}\[\]\x00-\x1f]/.test(value) &&
				!/[\\/]$/.test(value),
		)
	)
		return null;
	return (
		verb +
		(names.length === 1 ? " this file?" : " these " + names.length + " files?")
	);
}
export function ApprovalFileTargets({ args }: { args: unknown }) {
	const paths = fileTargets(redactMachineApproval(args));
	if (!paths.length) return null;
	return (
		<div>
			<strong>Requested files and folders</strong>
			<ul>
				{paths.map((path, index) => (
					<li key={index}>
						<code className="break-all">{path}</code>
					</li>
				))}
			</ul>
		</div>
	);
}
function inspectionProfile(args: unknown) {
	if (!isRecord(args) || typeof args.command !== "string") return;
	const commands = machineGrantCommandParts(args.command) ?? [
		args.command.trim(),
	];
	return machinePermissionProfiles.find(
		(profile) =>
			!profile.requiresFolder &&
			profile.rules.every((rule) => rule.tool === "run_command") &&
			commands.every((command) =>
				profile.rules.some((rule) => rule.command === command),
			),
	);
}

export function MachineApprovalReview({ payload }: { payload: unknown }) {
	const data = machineApprovalData(payload);
	if (!data) return null;
	const ownerReview =
		isRecord(payload) && payload.kind === "home_machine_write";
	const profile =
		ownerReview && data.tool === "run_command" && data.principal !== "Unknown"
			? inspectionProfile(data.args)
			: undefined;
	return (
		<section aria-label="Machine action details">
			{ownerReview ? (
				<p>
					Only the computer’s owner can approve this request. No active grant
					covered the whole action when the agent asked. The timer shows how
					long you have to respond. It does not indicate urgency.
				</p>
			) : null}
			{profile ? (
				<p>
					For recurring checks, review the <strong>{profile.name}</strong>{" "}
					profile under Machine grants on this agent’s page. It covers every
					command here. Approving once leaves your profile settings unchanged.
				</p>
			) : null}
			<ApprovalFileTargets args={data.args} />
			<Collapsible defaultOpen={!fileTargets(data.args).length}>
				<CollapsibleDefaultTrigger>Action details</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<p>Machine: {data.principal}</p>
					<p>Tool: {data.tool}</p>
					<p>Operation: {data.operation}</p>
					<p>Rule risk: {data.risk.replaceAll("_", " ")}</p>
					<p>Arguments (secret values are redacted):</p>
					<pre className="whitespace-pre-wrap break-words">
						{JSON.stringify(data.args, null, 2)}
					</pre>
				</CollapsibleDefaultContent>
			</Collapsible>
			{isRecord(payload) && payload.kind === "home_machine_write" ? (
				<p>
					Approve once to run these exact arguments. A grant also allows future
					calls with this tool from this chat on this computer and in the same
					workspace or folder until the time shown.
				</p>
			) : (
				<p>Permission applies once, to this exact action.</p>
			)}
		</section>
	);
}
