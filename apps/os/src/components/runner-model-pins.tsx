import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	type LocalExecutor,
	localExecutors,
} from "@tedix/api-contract/schemas/runner-routing";
import { useState } from "react";
import * as z from "zod";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { formatProviderName } from "@/lib/runner-policy-providers-read";

const workItemIdSchema = z.uuid();

export function WorkModelPinsSection({
	policy,
	workTitles,
	canEdit,
	busy,
	onAddPin,
	onRemovePin,
}: {
	policy: OrganizationRunnerPolicy;
	workTitles: ReadonlyMap<string, string>;
	canEdit: boolean;
	busy: boolean;
	onAddPin: (
		pin: { workItemId: string; executor: LocalExecutor; model: string },
		onSaved: () => void,
	) => void;
	onRemovePin: (workItemId: string, executor: LocalExecutor) => void;
}) {
	const pins = policy.routing.workModels ?? [];
	const [workItemId, setWorkItemId] = useState("");
	const [executor, setExecutor] = useState<LocalExecutor>("t3");
	const [model, setModel] = useState("");
	const trimmedWorkItemId = workItemId.trim();
	const workItemIdInvalid =
		trimmedWorkItemId !== "" &&
		!workItemIdSchema.safeParse(trimmedWorkItemId).success;
	const canPin =
		trimmedWorkItemId !== "" &&
		!workItemIdInvalid &&
		model.trim() !== "" &&
		!busy;

	return (
		<SettingsSection aria-label="Pinned Work models">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Pinned Work models</SectionTitle>
					<SectionDescription>
						Choose a preferred tool and model for a task. Remove the pin to use
						the usual selection rules.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				{pins.length === 0 ? (
					<Text as="p" tone="secondary">
						No Work Item has a model pin.
					</Text>
				) : (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Work Item</TableHead>
								<TableHead>Tool</TableHead>
								<TableHead>Model</TableHead>
								{canEdit && (
									<TableHead className="text-end">
										<span className="sr-only">Actions</span>
									</TableHead>
								)}
							</TableRow>
						</TableHeader>
						<TableBody>
							{pins.map((pin) => (
								<TableRow key={`${pin.workItemId}:${pin.executor}`}>
									<TableCell>
										{workTitles.get(pin.workItemId) ?? (
											<span className="font-mono type-tedix-caption">
												{pin.workItemId}
											</span>
										)}
									</TableCell>
									<TableCell>{formatProviderName(pin.executor)}</TableCell>
									<TableCell>{pin.model}</TableCell>
									{canEdit && (
										<TableCell className="text-end">
											<Button
												size="sm"
												variant="outline"
												aria-label={`Unpin ${workTitles.get(pin.workItemId) ?? pin.workItemId} (${formatProviderName(pin.executor)})`}
												disabled={busy}
												onClick={() =>
													onRemovePin(pin.workItemId, pin.executor)
												}
											>
												Unpin
											</Button>
										</TableCell>
									)}
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}

				{canEdit && (
					<form
						aria-label="Pin a Work Item to a model"
						className="flex flex-wrap items-center gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (!canPin) return;
							onAddPin(
								{
									workItemId: trimmedWorkItemId,
									executor,
									model: model.trim(),
								},
								() => {
									setWorkItemId("");
									setModel("");
								},
							);
						}}
					>
						<Input
							aria-label="Work Item ID"
							aria-invalid={workItemIdInvalid || undefined}
							aria-describedby={
								workItemIdInvalid ? "work-model-pin-id-error" : undefined
							}
							className="min-w-52 flex-1"
							size="sm"
							value={workItemId}
							onChange={(event) => setWorkItemId(event.target.value)}
							placeholder="Work Item ID"
						/>
						<Select
							value={executor}
							onValueChange={(value) => setExecutor(value as LocalExecutor)}
						>
							<SelectTrigger aria-label="Tool" className="w-40" size="sm">
								<SelectValue>
									{(val) => formatProviderName(String(val))}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{localExecutors.map((ex) => (
									<SelectItem key={ex} value={ex}>
										{formatProviderName(ex)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Input
							aria-label="Model"
							className="min-w-48 flex-1"
							size="sm"
							value={model}
							onChange={(event) => setModel(event.target.value)}
							placeholder="e.g. codex/gpt-6.2-sol"
						/>
						<Button type="submit" size="sm" disabled={!canPin}>
							Pin model
						</Button>
						{workItemIdInvalid && (
							<Text
								as="p"
								id="work-model-pin-id-error"
								role="caption"
								tone="error"
								className="basis-full"
							>
								Enter the full Work Item ID, for example
								3f2b8c1e-5a47-4d0b-9c6e-1a2b3c4d5e6f.
							</Text>
						)}
					</form>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
