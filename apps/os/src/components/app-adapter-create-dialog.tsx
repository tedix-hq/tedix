/**
 * "Add adapter" dialog for the app tools page.
 *
 * A manager picks a type, names the adapter and pastes its JSON config. Check
 * runs `appAdapters.preflight` (a dry run: nothing is stored). Save stays off
 * until the check passed for the exact type and config on screen, so editing
 * either one asks for a new check. A failed check lists the server's reasons.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	ADAPTER_TYPES,
	type AdapterType,
} from "@tedix/api-contract/schemas/adapters";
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
import { KumoSelect } from "@/components/kumo/select";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

type PreflightResult = Awaited<ReturnType<typeof osApi.appAdapters.preflight>>;

/** The config a text field holds: absent when empty, otherwise parsed JSON. */
function parseAdapterConfig(
	text: string,
):
	| { ok: true; config: JsonValue | undefined }
	| { ok: false; message: string } {
	if (text.trim() === "") return { ok: true, config: undefined };
	try {
		return { ok: true, config: JSON.parse(text) };
	} catch (error) {
		return {
			ok: false,
			message: `The settings aren’t valid JSON: ${errorMessage(error)}`,
		};
	}
}

const checkKey = (adapterType: AdapterType, configText: string) =>
	`${adapterType}\n${configText.trim()}`;

function AdapterCreateForm({
	appId,
	onClose,
}: {
	appId: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	const [adapterType, setAdapterType] = useState<AdapterType>("custom");
	const [name, setName] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [configText, setConfigText] = useState("");
	const [checked, setChecked] = useState<{
		key: string;
		result: PreflightResult;
	} | null>(null);

	const parsed = parseAdapterConfig(configText);
	const key = checkKey(adapterType, configText);
	const currentCheck = checked?.key === key ? checked.result : null;
	const trimmedName = name.trim();

	const check = useMutation({
		mutationFn: (input: { key: string; config: JsonValue | undefined }) =>
			osApi.appAdapters.preflight({
				appId,
				adapterType,
				config: input.config,
				operation: "create",
			}),
		onMutate: () => setChecked(null),
		onSuccess: (result, input) => setChecked({ key: input.key, result }),
	});
	const create = useMutation({
		mutationFn: () =>
			osApi.appAdapters.create({
				appId,
				name: trimmedName,
				displayName: displayName.trim() || undefined,
				adapterType,
				config: parsed.ok ? parsed.config : undefined,
			}),
		onSuccess: (adapter) => {
			toast.success(`${adapter.displayName || adapter.name} added`);
			onClose();
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appAdapters() });
		},
	});

	const busy = check.isPending || create.isPending;
	const canSave = currentCheck?.valid === true && trimmedName !== "" && !busy;
	const runCheck = () => {
		if (!parsed.ok) return;
		create.reset();
		check.mutate({ key, config: parsed.config });
	};
	const edited = () => {
		check.reset();
		create.reset();
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent size="base" showCloseButton={!busy}>
				<DialogHeader>
					<DialogTitle>Add adapter</DialogTitle>
					<DialogDescription>
						Check the settings first. Nothing is saved until the check passes
						and you choose Save.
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
					<KumoSelect
						label="Type"
						value={adapterType}
						items={ADAPTER_TYPES.map((type) => ({ value: type, label: type }))}
						onValueChange={(value) => {
							if (value) {
								setAdapterType(value as AdapterType);
								edited();
							}
						}}
						disabled={busy}
					/>
					<div className="grid gap-1.5">
						<Label htmlFor={`${formId}-name`}>Name</Label>
						<Input
							id={`${formId}-name`}
							autoFocus
							maxLength={100}
							value={name}
							disabled={busy}
							onChange={(event) => setName(event.target.value)}
						/>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor={`${formId}-display-name`}>
							Display name (optional)
						</Label>
						<Input
							id={`${formId}-display-name`}
							maxLength={200}
							value={displayName}
							disabled={busy}
							onChange={(event) => setDisplayName(event.target.value)}
						/>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor={`${formId}-config`}>Settings (JSON)</Label>
						<Textarea
							id={`${formId}-config`}
							rows={8}
							spellCheck={false}
							className="font-mono"
							placeholder='{ "baseUrl": "https://…" }'
							aria-invalid={!parsed.ok}
							value={configText}
							disabled={busy}
							onChange={(event) => {
								setConfigText(event.target.value);
								edited();
							}}
						/>
					</div>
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
					<Alert variant="destructive" data-adapter-check="failed">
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
					<Alert data-adapter-check="passed">
						<AlertTitle>Check passed</AlertTitle>
						<AlertDescription>
							{currentCheck.warnings.length > 0 && (
								<ul className="list-disc pl-4">
									{currentCheck.warnings.map((issue) => (
										<li key={`${issue.path}:${issue.message}`}>
											{issue.path}: {issue.message}
										</li>
									))}
								</ul>
							)}
							{currentCheck.simulation.requiredBindings.length > 0 && (
								<p>
									Secrets to bind after saving:{" "}
									{currentCheck.simulation.requiredBindings.join(", ")}
								</p>
							)}
						</AlertDescription>
					</Alert>
				)}
				{create.isError && (
					<Alert variant="destructive">
						<AlertTitle>The adapter was not saved</AlertTitle>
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
						disabled={busy || !parsed.ok}
						onClick={runCheck}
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
								: trimmedName === ""
									? "Name the adapter first."
									: "Check the settings first."
						}
					>
						{create.isPending ? "Saving…" : "Save"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function AdapterCreateDialog({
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
		<AdapterCreateForm appId={appId} onClose={() => onOpenChange(false)} />
	) : null;
}
