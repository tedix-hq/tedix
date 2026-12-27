import { CaretDown, CaretUp } from "@phosphor-icons/react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import type {
	CloudBrowserPageInput,
	PageField,
} from "@/lib/cloud-browser-page-input";

/**
 * Types into and scrolls the page in the Live View, which itself understands
 * neither a finger's swipe nor a phone keyboard.
 */
export function CloudBrowserTouchBar({
	input,
	note,
	run,
}: {
	input: CloudBrowserPageInput;
	/** Why the last action did nothing. */
	note: string;
	/** Runs one action and shows why it did nothing. */
	run: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
	const [text, setText] = useState("");
	const [sending, setSending] = useState(false);
	// Hidden until the page says which field was tapped.
	const [field, setField] = useState<PageField>("unknown");
	const readField = () => void input.field().then(setField, () => {});
	useEffect(() => {
		// A tap in the Live View takes the focus from this page. The tapped
		// field has it a moment later.
		let timer: ReturnType<typeof setTimeout>;
		const onBlur = () => {
			clearTimeout(timer);
			timer = setTimeout(readField, 500);
		};
		window.addEventListener("blur", onBlur);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("blur", onBlur);
		};
	}, [input]);
	async function submit(event: FormEvent) {
		event.preventDefault();
		if (sending) return;
		setSending(true);
		const done = await run(text ? () => input.type(text) : input.enter);
		setSending(false);
		if (done) setText("");
	}
	return (
		<form
			aria-label="Type and scroll in the page"
			className="shrink-0 border-kumo-line border-t px-2"
			onSubmit={submit}
		>
			{note ? (
				<p role="status" className="type-tedix-caption px-2 pt-1">
					{note}
				</p>
			) : null}
			<div className="flex items-center gap-1 py-0.5">
				{(["up", "down"] as const).map((direction) => (
					<Button
						key={direction}
						aria-label={`Scroll ${direction}`}
						size="icon-sm"
						variant="ghost"
						onClick={() => void run(() => input.scroll(direction))}
					>
						{direction === "up" ? (
							<CaretUp aria-hidden />
						) : (
							<CaretDown aria-hidden />
						)}
					</Button>
				))}
				<div className="min-w-0 flex-1">
					<Input
						aria-label="Text for the field you tapped"
						className="rounded-full bg-kumo-tint px-4"
						type={
							field === "password" || field === "unknown" ? "password" : "text"
						}
						value={text}
						onChange={(event) => setText(event.target.value)}
						onFocus={readField}
						placeholder="Tap a field, type here"
						maxLength={5000}
						autoCapitalize="off"
						autoComplete="off"
						autoCorrect="off"
						spellCheck={false}
						enterKeyHint="send"
					/>
				</div>
				<Button
					type="submit"
					size="sm"
					variant="secondary"
					disabled={sending}
					// Keeps the phone keyboard open for the next field.
					onMouseDown={(event) => event.preventDefault()}
				>
					{text ? "Type" : "Enter"}
				</Button>
			</div>
		</form>
	);
}
