import type { OsOutputContent } from "@tedix/api-contract/schemas/os-workspaces";
import { createRoot } from "react-dom/client";
import { DeckReadView } from "../src/components/deck-read-view";
import "../src/styles.css";

const content: Extract<OsOutputContent, { kind: "presentation" }> = {
	kind: "presentation",
	slides: [
		{ title: "Overview", bullets: ["Slide one"] },
		{ title: "Details", bullets: ["Slide two"] },
		{ title: "Next steps", bullets: ["Slide three"] },
	],
};

createRoot(document.getElementById("root")!).render(
	<main className="min-h-screen bg-kumo-base p-4 text-kumo-default">
		<DeckReadView content={content} />
	</main>,
);
