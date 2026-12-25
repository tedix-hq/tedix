import { useState } from "react";
import type {
	GetRoutingModeResult,
	RoutingMode,
	SetRoutingModeInput,
} from "@tedix/api-contract/schemas/routing-mode";
import {
	ROUTING_MODE_DESCRIPTIONS,
	ROUTING_MODE_LABELS,
} from "@tedix/api-contract/utils/routing-mode";
import { Button } from "@/components/kumo/button";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { formatPercent } from "@/lib/format";
import { absoluteTime } from "@/lib/time";

const MODES = (["adaptive", "quality", "economy"] as const).map((value) => ({
	value,
	label: ROUTING_MODE_LABELS[value],
}));

export function ModeSection({
	data,
	busy,
	onChange,
}: {
	data: GetRoutingModeResult;
	busy: boolean;
	onChange: (input: SetRoutingModeInput) => void;
}) {
	const { mode, economySuccessFloor } = data.organization;
	const savedFloor = String(Math.round(economySuccessFloor * 100));
	const [floor, setFloor] = useState(savedFloor);
	const [seededFloor, setSeededFloor] = useState(savedFloor);
	const [submittedFloor, setSubmittedFloor] = useState<string | null>(null);
	// Follow the saved value (a normalised save, another owner's edit or a
	// refetch) unless the input holds an edit that has not been submitted.
	if (savedFloor !== seededFloor) {
		setSeededFloor(savedFloor);
		setSubmittedFloor(null);
		if (floor === seededFloor || floor === submittedFloor) setFloor(savedFloor);
	}
	const floorValue = Number(floor) / 100;
	const floorValid =
		Number.isFinite(floorValue) && floorValue >= 0.5 && floorValue <= 0.99;
	return (
		<SettingsSection aria-label="Routing mode">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Routing mode</SectionTitle>
					<SectionDescription>
						Used only by the nightly retune, which reorders the agents in your
						routing rules. It does not change which agent Tedix picks for a
						task. Pins on a project or Work Item override it.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				{data.canEdit ? (
					<SegmentedControl<RoutingMode>
						ariaLabel="Organization routing mode"
						options={MODES}
						value={mode}
						onValueChange={(next) =>
							!busy && onChange({ scope: "organization", mode: next })
						}
					/>
				) : (
					<Text as="p">
						<strong>{ROUTING_MODE_LABELS[mode]}</strong>. Only an organization
						owner can change it.
					</Text>
				)}
				<Text as="p">{ROUTING_MODE_DESCRIPTIONS[mode]}</Text>
				{mode === "economy" &&
					(data.canEdit ? (
						<SettingsForm
							className="flex flex-wrap items-end gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (!floorValid || busy) return;
								setSubmittedFloor(floor);
								onChange({
									scope: "organization",
									mode,
									economySuccessFloor: floorValue,
								});
							}}
						>
							<label className="flex flex-col gap-1">
								<Text role="label" weight="medium">
									Lowest success rate (%)
								</Text>
								<Input
									size="sm"
									type="number"
									min={50}
									max={99}
									value={floor}
									onChange={(event) => setFloor(event.target.value)}
									aria-invalid={!floorValid}
								/>
							</label>
							<Button type="submit" size="sm" disabled={!floorValid || busy}>
								Save floor
							</Button>
						</SettingsForm>
					) : (
						<Text as="p">
							Lowest success rate: {formatPercent(economySuccessFloor)}.
						</Text>
					))}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

export function PinsSection({
	data,
	busy,
	onChange,
}: {
	data: GetRoutingModeResult;
	busy: boolean;
	onChange: (
		input: SetRoutingModeInput,
		options?: { onSuccess: () => void },
	) => void;
}) {
	const [scope, setScope] = useState<"project" | "work_item">("project");
	const [scopeId, setScopeId] = useState("");
	const [mode, setMode] = useState<RoutingMode>("quality");
	return (
		<SettingsSection aria-label="Routing mode pins">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Pins</SectionTitle>
					<SectionDescription>
						A Work Item pin wins over its project's pin, which wins over the
						organization's mode.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				{data.pins.length === 0 ? (
					<Text as="p" tone="secondary">
						No project or Work Item is pinned.
					</Text>
				) : (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Pinned on</TableHead>
								<TableHead>Mode</TableHead>
								<TableHead>Changed</TableHead>
								{data.canEdit && (
									<TableHead>
										<span className="sr-only">Actions</span>
									</TableHead>
								)}
							</TableRow>
						</TableHeader>
						<TableBody>
							{data.pins.map((pin) => (
								<TableRow key={`${pin.scope}:${pin.scopeId}`}>
									<TableCell>
										{pin.scope === "project" ? "Project" : "Work Item"}{" "}
										<strong>{pin.label ?? pin.scopeId}</strong>
									</TableCell>
									<TableCell>{ROUTING_MODE_LABELS[pin.mode]}</TableCell>
									<TableCell>{absoluteTime(pin.updatedAt)}</TableCell>
									{data.canEdit && (
										<TableCell className="text-end">
											<Button
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() =>
													onChange({
														scope: pin.scope,
														scopeId: pin.scopeId,
														mode: null,
													})
												}
											>
												Remove
											</Button>
										</TableCell>
									)}
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
				{data.canEdit && (
					<SettingsForm
						aria-label="Add a pin"
						className="flex flex-wrap items-center gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							const id = scopeId.trim();
							if (!id || busy) return;
							onChange(
								{ scope, scopeId: id, mode },
								{
									onSuccess: () =>
										setScopeId((current) =>
											current === scopeId ? "" : current,
										),
								},
							);
						}}
					>
						<SegmentedControl<"project" | "work_item">
							ariaLabel="Pin on"
							compact
							options={[
								{ value: "project", label: "Project" },
								{ value: "work_item", label: "Work Item" },
							]}
							value={scope}
							onValueChange={setScope}
						/>
						<Input
							aria-label={scope === "project" ? "Project ID" : "Work Item ID"}
							className="min-w-48 flex-1"
							size="sm"
							value={scopeId}
							onChange={(event) => setScopeId(event.target.value)}
							placeholder={
								scope === "project"
									? "Paste the project ID"
									: "Paste the Work Item ID"
							}
						/>
						<SegmentedControl<RoutingMode>
							ariaLabel="Pinned mode"
							compact
							options={MODES}
							value={mode}
							onValueChange={setMode}
						/>
						<Button type="submit" size="sm" disabled={!scopeId.trim() || busy}>
							Pin
						</Button>
					</SettingsForm>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
