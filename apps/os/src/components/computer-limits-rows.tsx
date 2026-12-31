import {
	type ComputerLimits,
	DEFAULT_COMPUTER_LIMITS,
} from "@tedix/api-contract/schemas/computer-limits";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { SettingsRow } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import {
	COMPUTER_LIMIT_FIELDS,
	computerLimitValue,
	withComputerLimit,
} from "@/lib/computer-limits";

/** Limits every connected computer checks before it starts new Work. */
export function ComputerLimitsRows({
	limits,
	canEdit,
	busy,
	onSave,
}: {
	limits: ComputerLimits | null | undefined;
	canEdit: boolean;
	busy: boolean;
	onSave: (next: ComputerLimits, onSaved: () => void) => void;
}) {
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	return COMPUTER_LIMIT_FIELDS.map((field) => {
		const saved = computerLimitValue(limits, field.id);
		const usual = computerLimitValue(DEFAULT_COMPUTER_LIMITS, field.id)!;
		const text = drafts[field.id] ?? String(saved ?? usual);
		const value = Number(text);
		const next =
			text.trim() && Number.isFinite(value)
				? withComputerLimit(limits, field.id, value)
				: null;
		const changed = value !== (saved ?? usual);
		const discard = () => setDrafts(({ [field.id]: _saved, ...rest }) => rest);
		return (
			<SettingsRow
				key={field.id}
				title={field.title}
				description={`${field.description} Usually ${usual}${field.unit ? ` ${field.unit}` : ""}.`}
			>
				{canEdit ? (
					<form
						className="flex flex-wrap items-center gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (next && changed && !busy) onSave(next, discard);
						}}
					>
						<Input
							aria-invalid={!next}
							aria-label={
								field.unit ? `${field.title} (${field.unit})` : field.title
							}
							className="w-28"
							disabled={busy}
							inputMode="decimal"
							onChange={(event) =>
								setDrafts({ ...drafts, [field.id]: event.target.value })
							}
							size="sm"
							value={text}
						/>
						{field.unit ? (
							<Text as="span" role="label" tone="secondary">
								{field.unit}
							</Text>
						) : null}
						<Button
							disabled={!next || !changed || busy}
							size="sm"
							type="submit"
							variant="outline"
						>
							Save
						</Button>
					</form>
				) : (
					<Text as="p" role="label" tone="secondary">
						{saved ?? usual}
						{field.unit ? ` ${field.unit}` : ""}
					</Text>
				)}
			</SettingsRow>
		);
	});
}
