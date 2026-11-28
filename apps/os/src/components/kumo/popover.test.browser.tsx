import { KumoPortalProvider } from "@cloudflare/kumo/utils";
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
	Popover,
	PopoverContent,
	PopoverTitle,
	PopoverTrigger,
} from "./popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./select";
import "../../styles.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle(
	"dark",
	params.get("theme") === "dark",
);

function Fixture() {
	const [provider, setProvider] = useState<HTMLDivElement | null>(null);
	const [explicit, setExplicit] = useState<HTMLDivElement | null>(null);
	const [choice, setChoice] = useState("alpha");
	const initialFocus = useRef<HTMLInputElement>(null);
	const finalFocus = useRef<HTMLButtonElement>(null);
	const target = params.get("target");
	const focus = params.get("focus");
	const compact = params.has("compact");
	return (
		<main style={{ minHeight: "200vh", padding: 24 }}>
			<div id="style-reference" className="shadow-tedix-floating" hidden />
			<div id="provider-portal" ref={setProvider} />
			<div id="explicit-portal" ref={setExplicit} />
			<p id="outside-nonfocusable" style={{ width: "fit-content" }}>
				Outside nonfocusable
			</p>
			<input aria-label="Before popup" />
			<KumoPortalProvider container={provider}>
				<Popover>
					<PopoverTrigger
						openOnHover={params.has("hover")}
						style={
							compact
								? { marginTop: 120, marginLeft: 120 }
								: { position: "fixed", right: 8, bottom: 8 }
						}
					>
						Open popup
					</PopoverTrigger>
					<PopoverContent
						container={
							target === "explicit"
								? explicit
								: target === "body"
									? document.body
									: undefined
						}
						initialFocus={
							focus === "custom"
								? initialFocus
								: focus === "none"
									? false
									: undefined
						}
						finalFocus={
							focus === "custom"
								? finalFocus
								: focus === "none"
									? false
									: undefined
						}
						align="end"
						className={compact ? "w-56 gap-2" : "w-[40rem] gap-2"}
					>
						<PopoverTitle>Adapter popup</PopoverTitle>
						<input aria-label="First field" />
						<input aria-label="Chosen field" ref={initialFocus} />
						<Select
							value={choice}
							onValueChange={(value) => {
								if (value) setChoice(value);
							}}
						>
							<SelectTrigger aria-label="Nested choice" size="sm">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="alpha">Alpha</SelectItem>
								<SelectItem value="beta">Beta</SelectItem>
							</SelectContent>
						</Select>
						{compact ? null : (
							<div style={{ minHeight: 1200 }}>Scrollable popup content</div>
						)}
					</PopoverContent>
				</Popover>
			</KumoPortalProvider>
			<button ref={finalFocus}>After popup</button>
			<input aria-label="After input" />
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<Fixture />);
