import type { ReactNode } from "react";
import { Text } from "@/components/kumo/text";
import { decisionText } from "@/shared/os-copy-decisions";

export const NO_RECOMMENDATION = "No recommendation given.";

export type ChoiceEffect = {
	id?: string;
	label: string;
	effect: ReactNode;
	recommended?: boolean;
};

/** Every card in Needs you explains its buttons and its advice this way. */
export function ChoiceEffects({
	choices,
	advice,
}: {
	choices: readonly ChoiceEffect[];
	/** Advice that names no single choice; an empty string says there is none. */
	advice?: ReactNode;
}) {
	return (
		<div className="fd-outcomes-section grid gap-1.5">
			<Text role="label">{decisionText("What each choice does")}</Text>
			<dl
				className="m-0 grid gap-1.5 text-sm"
				aria-label={decisionText("What happens")}
			>
				{choices.map(({ id, label, effect, recommended }) => (
					<div key={id ?? label} className="flex flex-wrap gap-x-1.5">
						<dt
							className="font-semibold after:content-[':']"
							data-recommended={recommended || undefined}
						>
							{label}
							{recommended && <span> · {decisionText("Recommended")}</span>}
						</dt>
						<dd className="m-0 text-kumo-subtle">{effect}</dd>
					</div>
				))}
			</dl>
			{advice === undefined ? null : (
				<Text as="p">
					{advice ? (
						<>
							<strong>{decisionText("Recommended:")}</strong> {advice}
						</>
					) : (
						decisionText(NO_RECOMMENDATION)
					)}
				</Text>
			)}
		</div>
	);
}
