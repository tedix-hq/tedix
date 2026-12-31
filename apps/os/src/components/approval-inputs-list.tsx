import { useState } from "react";
import { Button } from "@/components/kumo/button";
import type { ApprovalInput } from "@/lib/approval-inputs";

/** Past this many characters a value folds until the person opens it. */
const FOLD_AT = 400;

/** What a request would send or change, input by input and never cut for good. */
export function ApprovalInputsList({
	inputs,
	omitted = false,
}: {
	inputs: readonly ApprovalInput[];
	omitted?: boolean;
}) {
	if (inputs.length === 0 && !omitted) return null;
	return (
		<div className="grid min-w-0 gap-1.5">
			{inputs.length > 0 ? (
				<dl className="m-0 grid min-w-0 gap-1.5">
					{inputs.map((input) => (
						<div
							className="grid min-w-0 sm:grid-cols-[7rem_minmax(0,1fr)] sm:gap-x-3"
							key={input.key}
						>
							<dt className="wrap-anywhere text-kumo-subtle type-tedix-label">
								{input.label}
							</dt>
							<dd className="m-0 min-w-0 text-kumo-default type-tedix-body">
								<InputValue input={input} />
							</dd>
						</div>
					))}
				</dl>
			) : null}
			{omitted ? (
				<p className="m-0 text-kumo-subtle type-tedix-label">
					There is more to this request. Open Details to see all of it.
				</p>
			) : null}
		</div>
	);
}

function InputValue({ input }: { input: ApprovalInput }) {
	const [open, setOpen] = useState(false);
	const folds = input.value.length > FOLD_AT;
	return (
		<>
			<span className="block whitespace-pre-wrap wrap-anywhere">
				{folds && !open
					? `${input.value.slice(0, FOLD_AT).trimEnd()}…`
					: input.value}
			</span>
			{folds ? (
				<Button
					aria-expanded={open}
					aria-label={`${open ? "Show less" : "Show all"}: ${input.label}`}
					className="-ml-2"
					onClick={() => setOpen(!open)}
					size="sm"
					variant="ghost"
				>
					{open ? "Show less" : "Show all"}
				</Button>
			) : null}
		</>
	);
}
