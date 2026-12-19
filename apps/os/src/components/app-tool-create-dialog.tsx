/**
 * "Add tool" dialog for the app tools page.
 *
 * A manager names a tool, pastes its input schema and states what one call
 * does. Check runs `appTools.preflight` (a dry run: nothing is stored). Save
 * stays off until the check passed for the exact fields on screen, so editing
 * any of them asks for a new check. A failed check lists the server's reasons.
 */

import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Radio } from "@/components/kumo/radio";
import { KumoSelect } from "@/components/kumo/select";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import {
	draftProblem,
	safetyUpdateInput,
	type SafetyDraft,
} from "./app-tool-safety-draft";
import {
	IMPACT_CHOICES,
	impactFor,
	WRITE_CAPABILITY_CHOICES,
	type ImpactValue,
} from "./app-tool-safety-impact";

type PreflightResult = Awaited<ReturnType<typeof osApi.appTools.preflight>>;

const TOOL_TYPES = ["rpc", "mcp", "external", "native"] as const;
type ToolType = (typeof TOOL_TYPES)[number];
const DEFAULT_INPUT_SCHEMA = '{ "type": "object", "properties": {} }';

/** The schema a text field holds: a JSON object, or the reason it is not. */
export function parseToolInputSchema(
	text: string,
):
	| { ok: true; schema: Record<string, unknown> }
	| { ok: false; message: string } {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return {
			ok: false,
			message: `Input schema is not valid JSON: ${errorMessage(error)}`,
		};
	}
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return { ok: false, message: "Input schema must be a JSON object." };
	return { ok: true, schema: value as Record<string, unknown> };
}

function ToolCreateForm({
	appId,
	onClose,
}: {
	appId: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	const [toolId, setToolId] = useState("");
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [toolType, setToolType] = useState<ToolType>("rpc");
	const [adapterScope, setAdapterScope] = useState("primary");
	const [schemaText, setSchemaText] = useState(DEFAULT_INPUT_SCHEMA);
	const [safety, setSafety] = useState<SafetyDraft>({
		writeCapability: null,
		impact: null,
		actionType: "",
		sensitiveData: false,
		publicEgress: false,
	});
	const [checked, setChecked] = useState<{
		key: string;
		result: PreflightResult;
	} | null>(null);

	const parsed = parseToolInputSchema(schemaText);
	const trimmedId = toolId.trim();
	const trimmedTitle = title.trim();
	const scope = adapterScope.trim() || "primary";
	const key = [
		trimmedId,
		toolType,
		trimmedTitle,
		scope,
		schemaText.trim(),
	].join("\n");
	const currentCheck = checked?.key === key ? checked.result : null;
	const problem = draftProblem(safety);

	const check = useMutation({
		mutationFn: (input: { key: string; schema: Record<string, unknown> }) =>
			osApi.appTools.preflight({
				appId,
				operation: "create",
				toolId: trimmedId,
				toolTypeId: toolType,
				title: trimmedTitle,
				inputSchema: input.schema as never,
				adapterScope: scope,
			}),
		onMutate: () => setChecked(null),
		onSuccess: (result, input) => setChecked({ key: input.key, result }),
	});
	const create = useMutation({
		mutationFn: () =>
			osApi.appTools.create({
				appId,
				toolId: trimmedId,
				toolTypeId: toolType,
				title: trimmedTitle,
				description: description.trim() || null,
				inputSchema: (parsed.ok ? parsed.schema : {}) as never,
				adapterScope: scope,
				...safetyUpdateInput({ meta: null }, safety),
			}),
		onSuccess: () => {
			toast.success(`${trimmedTitle} added`);
			onClose();
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({
				queryKey: osQuery.mcpServer.previewToolScopes.key({ type: "query" }),
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});

	const busy = check.isPending || create.isPending;
	const filled = trimmedId !== "" && trimmedTitle !== "";
	const canCheck = filled && parsed.ok && !busy;
	const canSave =
		currentCheck?.valid === true && filled && problem === null && !busy;
	const edited = () => {
		check.reset();
		create.reset();
	};
	const updateSafety = (patch: Partial<SafetyDraft>) => {
		setSafety((current) => {
			const next = { ...current, ...patch };
			return { ...next, impact: impactFor(next.writeCapability, next.impact) };
		});
		create.reset();
	};
	const impactChoices =
		safety.writeCapability === "destructive"
			? IMPACT_CHOICES.filter((choice) => choice.destructive)
			: IMPACT_CHOICES;

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent size="lg" showCloseButton={!busy}>
				<DialogHeader>
					<DialogTitle>Add tool</DialogTitle>
					<DialogDescription>
						Check the tool first. Nothing is saved until the check passes and
						you choose Save.
					</DialogDescription>
				</DialogHeader>
				<form
					id={formId}
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (canSave) create.mutate();
					}}
				>
					<Input
						label="Tool ID"
						description="Lowercase words joined by underscores, for example create_invoice."
						autoFocus
						maxLength={100}
						value={toolId}
						disabled={busy}
						onChange={(event) => {
							setToolId(event.target.value);
							edited();
						}}
					/>
					<Input
						label="Title"
						maxLength={200}
						value={title}
						disabled={busy}
						onChange={(event) => {
							setTitle(event.target.value);
							edited();
						}}
					/>
					<Input
						label="Description (optional)"
						maxLength={1000}
						value={description}
						disabled={busy}
						onChange={(event) => setDescription(event.target.value)}
					/>
					<KumoSelect
						label="Type"
						value={toolType}
						items={TOOL_TYPES.map((type) => ({ value: type, label: type }))}
						onValueChange={(value) => {
							if (value) {
								setToolType(value as ToolType);
								edited();
							}
						}}
						disabled={busy}
					/>
					<Input
						label="Adapter scope"
						description='Which adapters can run it: "primary", "all", or adapter IDs.'
						value={adapterScope}
						disabled={busy}
						onChange={(event) => {
							setAdapterScope(event.target.value);
							edited();
						}}
					/>
					<div className="grid gap-1.5">
						<Label htmlFor={`${formId}-schema`}>Input schema (JSON)</Label>
						<Textarea
							id={`${formId}-schema`}
							rows={6}
							spellCheck={false}
							className="font-mono"
							aria-invalid={!parsed.ok}
							value={schemaText}
							disabled={busy}
							onChange={(event) => {
								setSchemaText(event.target.value);
								edited();
							}}
						/>
					</div>
					<Radio.Group<SafetyDraft["writeCapability"]>
						legend="What does one call do?"
						appearance="card"
						value={safety.writeCapability}
						disabled={busy}
						onValueChange={(value) => updateSafety({ writeCapability: value })}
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
					{safety.writeCapability && safety.writeCapability !== "read" && (
						<Radio.Group<ImpactValue | null>
							legend="How far can one call reach?"
							appearance="card"
							value={safety.impact}
							disabled={busy}
							onValueChange={(value) => updateSafety({ impact: value })}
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
						description="A short name for what one call does, for example comment_on_issue."
						placeholder="comment_on_issue"
						maxLength={63}
						value={safety.actionType}
						disabled={busy}
						onChange={(event) =>
							updateSafety({ actionType: event.target.value })
						}
					/>
				</form>
				{!parsed.ok && (
					<Alert variant="destructive">
						<AlertDescription>{parsed.message}</AlertDescription>
					</Alert>
				)}
				{check.isError && (
					<Alert variant="destructive">
						<AlertTitle>The check could not run</AlertTitle>
						<AlertDescription>{errorMessage(check.error)}</AlertDescription>
					</Alert>
				)}
				{currentCheck && !currentCheck.valid && (
					<Alert variant="destructive" data-tool-check="failed">
						<AlertTitle>Check failed. Fix these before saving.</AlertTitle>
						<AlertDescription>
							<ul className="list-disc pl-4">
								{currentCheck.errors.map((issue) => (
									<li key={`${issue.path}:${issue.message}`}>
										{issue.path}: {issue.message}
									</li>
								))}
							</ul>
						</AlertDescription>
					</Alert>
				)}
				{currentCheck?.valid && (
					<Alert data-tool-check="passed">
						<AlertTitle>Check passed</AlertTitle>
						{currentCheck.warnings.length > 0 && (
							<AlertDescription>
								<ul className="list-disc pl-4">
									{currentCheck.warnings.map((issue) => (
										<li key={`${issue.path}:${issue.message}`}>
											{issue.path}: {issue.message}
										</li>
									))}
								</ul>
							</AlertDescription>
						)}
					</Alert>
				)}
				{create.isError && (
					<Alert variant="destructive">
						<AlertTitle>The tool was not saved</AlertTitle>
						<AlertDescription>{errorMessage(create.error)}</AlertDescription>
					</Alert>
				)}
				<DialogFooter>
					<Button variant="outline" disabled={busy} onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant="outline"
						loading={check.isPending}
						disabled={!canCheck}
						onClick={() => {
							if (!parsed.ok) return;
							create.reset();
							check.mutate({ key, schema: parsed.schema });
						}}
					>
						{check.isPending ? "Checking…" : "Check"}
					</Button>
					<Button
						type="submit"
						form={formId}
						loading={create.isPending}
						disabled={!canSave}
						title={
							canSave
								? undefined
								: !filled
									? "Give the tool an ID and a title first."
									: (problem ?? "Check the tool first.")
						}
					>
						{create.isPending ? "Saving…" : "Save"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function ToolCreateDialog({
	appId,
	open,
	onOpenChange,
}: {
	appId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	// Mounted only while open, so each opening starts from an empty form.
	return open ? (
		<ToolCreateForm appId={appId} onClose={() => onOpenChange(false)} />
	) : null;
}
