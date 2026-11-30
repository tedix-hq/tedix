import { afterEach, expect, it } from "vite-plus/test";
import { setOsFormattingPreferences } from "@/lib/format";
import { OS_COPY, decisionText } from "./os-copy";

afterEach(() => setOsFormattingPreferences({ locale: null, timezone: null }));

it("follows personal Spanish preferences after the app modules have already loaded", () => {
	expect(OS_COPY.decisionDeck.title).toBe("One decision at a time");
	setOsFormattingPreferences({ locale: "es-MX", timezone: "Europe/Madrid" });
	expect(OS_COPY.decisionDeck.title).toBe("Una decisión a la vez");
	expect(OS_COPY.feed.filters.all).toBe("Para ti");
	expect(OS_COPY.feedDeckVisual.clear).toBe("Todo decidido");
	expect(OS_COPY.workspace.overview).toBe("Resumen");
	expect(OS_COPY.work.status).toBe("Estado");
	expect(OS_COPY.work.objective).toBe("Meta");
	expect(OS_COPY.work.objectives).toBe("Metas");
	expect(OS_COPY.work.dispositions).toEqual({
		proposed: "Propuesto",
		accepted: "Aceptado",
		completed: "Completado",
		cancelled: "Cancelado",
	});
	expect(OS_COPY.decisionDeck.cardKinds.question).toBe("Solicitud");
	expect(OS_COPY.feed.filters.attention).toBe(
		OS_COPY.feed.timeline.status.needsYou,
	);
	expect(OS_COPY.learning.shorter("introducciones")).toContain(
		"textos más breves",
	);
	expect(decisionText("Confirm decision")).toBe("Confirmar decisión");
	setOsFormattingPreferences({ locale: "en-GB", timezone: null });
	expect(OS_COPY.feed.filters.all).toBe("All");
	expect(OS_COPY.workspace.overview).toBe("Overview");
	expect(OS_COPY.work.dispositions.accepted).toBe("Accepted");
	expect(OS_COPY.work.status).toBe("Status");
	expect(OS_COPY.work.objective).toBe("Goal");
	expect(OS_COPY.work.objectives).toBe("Goals");
	expect(decisionText("Confirm decision")).toBe("Confirm decision");
});
