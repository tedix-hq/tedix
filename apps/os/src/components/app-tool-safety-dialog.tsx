import { errorMessage } from "@/lib/orpc-error";
/**
 * "Edit safety" on one Tools tab row: state what the tool does so Tedix can
 * decide when a person has to approve a call.
 *
 * Upstream MCP servers that send no annotations leave a tool UNDECLARED, which
 * every gate treats as write-capable. Before this dialog the only way to
 * classify such a tool was a raw `PATCH /apps/{appId}/tools/{toolId}`.
 *
 * The server refuses a write class without a fitting risk tier and reach
 * (`toolClassDeclarationGap`), so the dialog always sends the class together
 * with `_meta["com.tedix/policy"].riskTier` and `blastRadius`. Stating both in
 * one save is also what marks the row `declared`; the server, not this dialog,
 * sets that flag.
 *
 * Preflight runs when the dialog opens. It checks the tool's existing setup
 * that every update re-validates (name, input and output fields, adapter
 * routing); it does not judge the declaration itself.
 */

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck } from "@phosphor-icons/react";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	parseToolPolicyMetadata,
	TEDIX_TOOL_POLICY_META_KEY,
	ToolActionTypeSchema,
	type ToolBlastRadius,
	type ToolOperationalRiskTier,
	type ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Radio } from "@/components/kumo/radio";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

// ---------------------------------------------------------------------------
// Choices
// ---------------------------------------------------------------------------

export const WRITE_CAPABILITY_CHOICES: ReadonlyArray<{
	value: ToolWriteCapability;
	label: string;
	description: string;
}> = [
	{
		value: "read",
		label: "Only reads",
		description: "It looks things up and changes nothing.",
	},
	{
		value: "write",
		label: "Changes things",
		description:
			"It creates or updates something, such as posting a comment or editing a record.",
	},
	{
		value: "destructive",
		label: "Deletes or can't be undone",
		description:
			"It deletes data or makes a change that cannot be reversed. A person approves every call.",
	},
];

/**
 * How far one call reaches. Each value pairs a risk tier with a reach the
 * server accepts for it (`ToolPolicyMetadataSchema`).
 */
export const IMPACT_CHOICES: ReadonlyArray<{
	value: `${ToolOperationalRiskTier}:${ToolBlastRadius}`;
	label: string;
	description: string;
	/** Allowed for a destructive tool (a bounded write is refused). */
	destructive: boolean;
}> = [
	{
		value: "bounded_write:single_resource",
		label: "A small change to one item",
		description: "For example, adding a comment or updating one record.",
		destructive: false,
	},
	{
		value: "bounded_write:tenant",
		label: "Small changes across this organization",
		description:
			"For example, tagging several records. Each change is easy to check or undo.",
		destructive: false,
	},
	{
		value: "high_impact_write:tenant",
		label: "A big change in this organization",
		description:
			"Hard to undo, or it runs code, spends money or changes who can see something. A person approves every call.",
		destructive: true,
	},
	{
		value: "high_impact_write:multi_tenant",
		label: "A big change beyond this organization",
		description:
			"Hard to undo, and it can affect other organizations too. A person approves every call.",
		destructive: true,
	},
	{
		value: "external_side_effect:external_system",
		label: "An action outside Tedix",
		description:
			"It sends a message or file, posts in public, or moves money through another service. A person approves every call.",
		destructive: true,
	},
];

export type ImpactValue = (typeof IMPACT_CHOICES)[number]["value"];

export function impactFor(
	writeCapability: ToolWriteCapability | null,
	impact: ImpactValue | null,
): ImpactValue | null {
	if (writeCapability !== "destructive" || impact === null) return impact;
	return IMPACT_CHOICES.find((choice) => choice.value === impact)?.destructive
		? impact
		: null;
}

/** The tier and reach stored on the tool, when they form a valid write pair. */
function storedImpact(tool: AppTool): ImpactValue | null {
	const policy = parseToolPolicyMetadata(tool.meta);
	if (!policy?.riskTier || !policy.blastRadius) return null;
	const value = `${policy.riskTier}:${policy.blastRadius}`;
	return IMPACT_CHOICES.some((choice) => choice.value === value)
		? (value as ImpactValue)
		: null;
}

export interface SafetyDraft {
	writeCapability: ToolWriteCapability | null;
	impact: ImpactValue | null;
	actionType: string;
	sensitiveData: boolean;
	publicEgress: boolean;
}

function draftFromTool(tool: AppTool): SafetyDraft {
	const writeCapability = tool.writeCapability ?? null;
	return {
		writeCapability,
		impact: impactFor(writeCapability, storedImpact(tool)),
		actionType: tool.actionType ?? "",
		sensitiveData: tool.sensitiveData === true,
		publicEgress: tool.publicEgress === true,
	};
}

/** Why the draft cannot be saved yet, or null when it can. */
export function draftProblem(draft: SafetyDraft): string | null {
	if (!draft.writeCapability) return "Choose what the tool does.";
	if (draft.writeCapability !== "read" && !draft.impact)
		return "Choose how far one call can reach.";
	const actionType = draft.actionType.trim();
	if (actionType && !ToolActionTypeSchema.safeParse(actionType).success)
		return "Write the action type in lowercase words joined by underscores, for example comment_on_issue.";
	return null;
}

/**
 * The PATCH body for a complete draft. The class and tier always travel
 * together: the server refuses a write class without a tier, and a save that
 * states both is what marks the row declared. Other `_meta` keys and other
 * policy fields are kept; `declared` is left for the server to decide.
 */
export function safetyUpdateInput(
	tool: Pick<AppTool, "meta">,
	draft: SafetyDraft,
) {
	const writeCapability = draft.writeCapability ?? "read";
	const [riskTier, blastRadius] =
		writeCapability === "read" || !draft.impact
			? (["read", "none"] as const)
			: (draft.impact.split(":") as [ToolOperationalRiskTier, ToolBlastRadius]);
	const meta: Record<string, JsonValue> = { ...(tool.meta ?? {}) };
	const rawPolicy = meta[TEDIX_TOOL_POLICY_META_KEY];
	const {
		declared: _declared,
		writeCapability: _wire,
		...policy
	} = rawPolicy && typeof rawPolicy === "object" && !Array.isArray(rawPolicy)
		? rawPolicy
		: {};
	meta[TEDIX_TOOL_POLICY_META_KEY] = { ...policy, riskTier, blastRadius };
	const actionType = draft.actionType.trim();
	return {
		writeCapability,
		meta,
		actionType: actionType || null,
		sensitiveData: draft.sensitiveData,
		publicEgress: draft.publicEgress,
	};
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

export function ToolSafetyDialog({
	tool,
	appId,
	canManage,
}: {
	tool: AppTool;
	appId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<SafetyDraft>(() => draftFromTool(tool));
	const update = (patch: Partial<SafetyDraft>) =>
		setDraft((current) => {
			const next = { ...current, ...patch };
			return { ...next, impact: impactFor(next.writeCapability, next.impact) };
		});

	const preflight = useMutation({
		mutationFn: () =>
			osApi.appTools.preflight({
				appId,
				operation: "update",
				toolId: tool.toolId,
				toolTypeId: tool.toolTypeId,
				inputSchema: tool.inputSchema,
				outputSchema: tool.outputSchema,
				adapterScope: tool.adapterScope ?? undefined,
				authRequired: tool.authRequired ?? false,
				config: tool.config,
			}),
	});

	const save = useMutation({
		mutationFn: () =>
			osApi.appTools.update({
				appId,
				toolId: tool.id,
				...safetyUpdateInput(tool, draft),
			}),
		onSuccess: () => {
			toast.success(`Saved what ${tool.title} does`);
			setOpen(false);
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({
				queryKey: osQuery.mcpServer.previewToolScopes.key({ type: "query" }),
			});
			// The Overview tab renders the same rows via apps.getByIdWithTools.
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});

	const onOpenChange = (next: boolean) => {
		setOpen(next);
		if (!next) return;
		setDraft(draftFromTool(tool));
		save.reset();
		preflight.mutate();
	};

	const problem = draftProblem(draft);
	const check = preflight.data;
	const canSave =
		canManage && problem === null && check?.valid === true && !save.isPending;
	const impactChoices =
		draft.writeCapability === "destructive"
			? IMPACT_CHOICES.filter((choice) => choice.destructive)
			: IMPACT_CHOICES;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogTrigger
				render={
					<Button
						variant="outline"
						size="sm"
						disabled={!canManage}
						title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
						aria-label={canManage ? `Edit safety for ${tool.title}` : undefined}
						icon={<ShieldCheck size={14} />}
					/>
				}
			>
				Edit safety
			</DialogTrigger>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>What {tool.title} does</DialogTitle>
					<DialogDescription>
						Tedix uses these answers to decide when a person has to approve a
						call. Until someone answers, Tedix treats the tool as one that
						changes things and asks first.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-5"
					onSubmit={(event) => {
						event.preventDefault();
						if (canSave) save.mutate();
					}}
				>
					{/* null, not undefined: the group stays controlled before a choice. */}
					<Radio.Group<ToolWriteCapability | null>
						legend="What does one call do?"
						appearance="card"
						value={draft.writeCapability}
						onValueChange={(value) => update({ writeCapability: value })}
					>
						{WRITE_CAPABILITY_CHOICES.map((choice) => (
							<Radio.Item
								key={choice.value}
								value={choice.value}
								label={choice.label}
								description={choice.description}
							/>
						))}
					</Radio.Group>

					{draft.writeCapability && draft.writeCapability !== "read" && (
						<Radio.Group<ImpactValue | null>
							legend="How far can one call reach?"
							appearance="card"
							value={draft.impact}
							onValueChange={(value) => update({ impact: value })}
						>
							{impactChoices.map((choice) => (
								<Radio.Item
									key={choice.value}
									value={choice.value}
									label={choice.label}
									description={choice.description}
								/>
							))}
						</Radio.Group>
					)}

					<Input
						label="Action type (optional)"
						description="A short name for what one call does, for example comment_on_issue. An organization admin can let a named action run without asking. Leave it empty to keep the normal approval."
						placeholder="comment_on_issue"
						value={draft.actionType}
						maxLength={63}
						onChange={(event) => update({ actionType: event.target.value })}
					/>

					<div className="grid gap-3">
						<div className="grid gap-1">
							<Checkbox
								label="Returns sensitive information"
								checked={draft.sensitiveData}
								onCheckedChange={(checked) =>
									update({ sensitiveData: checked === true })
								}
							/>
							<Text as="p" role="label" tone="secondary" className="m-0 pl-6">
								After an agent reads from this tool, that run cannot send
								anything to the public internet or be approved automatically
								until an owner or admin allows it.
							</Text>
						</div>
						<div className="grid gap-1">
							<Checkbox
								label="Sends to the public internet"
								checked={draft.publicEgress}
								onCheckedChange={(checked) =>
									update({ publicEgress: checked === true })
								}
							/>
							<Text as="p" role="label" tone="secondary" className="m-0 pl-6">
								It publishes, shares a link, posts, or sends a message outside
								Tedix. A run that has read sensitive information cannot use it.
							</Text>
						</div>
					</div>

					<PreflightResult
						isPending={preflight.isPending}
						error={preflight.error}
						check={check}
						onRetry={() => preflight.mutate()}
					/>

					{save.isError && (
						<Alert variant="destructive">
							<AlertTitle>Not saved</AlertTitle>
							<AlertDescription>{errorMessage(save.error)}</AlertDescription>
						</Alert>
					)}

					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={!canSave}
							title={problem ?? undefined}
							loading={save.isPending}
						>
							Save
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

type PreflightResponse = Awaited<ReturnType<typeof osApi.appTools.preflight>>;

function PreflightResult({
	isPending,
	error,
	check,
	onRetry,
}: {
	isPending: boolean;
	error: Error | null;
	check: PreflightResponse | undefined;
	onRetry: () => void;
}) {
	if (isPending) {
		return (
			<Text as="p" role="label" tone="secondary" className="m-0">
				Checking the tool's setup before you save…
			</Text>
		);
	}
	if (error) {
		return (
			<Alert variant="destructive" data-testid="tool-safety-preflight">
				<AlertTitle>Could not check this tool</AlertTitle>
				<AlertDescription>
					{errorMessage(error)}{" "}
					<Button type="button" variant="link" onClick={onRetry}>
						Check again
					</Button>
				</AlertDescription>
			</Alert>
		);
	}
	if (!check) return null;
	const issues = [...check.errors, ...check.warnings];
	return (
		<Alert
			variant={check.valid ? "info" : "destructive"}
			data-testid="tool-safety-preflight"
		>
			<AlertTitle>
				{check.valid ? "Ready to save" : "This tool cannot be saved yet"}
			</AlertTitle>
			<AlertDescription>
				<p>
					{check.valid
						? "The tool's name, input fields and adapter routing passed the check."
						: "Fix the problems below in the tool's setup first."}{" "}
					Agents see the change the next time their tool list refreshes.
				</p>
				{issues.length > 0 && (
					<ul className="m-0 list-disc pl-5">
						{issues.map((issue) => (
							<li key={`${issue.path}:${issue.message}`}>
								{issue.path ? `${issue.path}: ` : ""}
								{issue.message}
							</li>
						))}
					</ul>
				)}
			</AlertDescription>
		</Alert>
	);
}
