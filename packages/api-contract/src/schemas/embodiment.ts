import * as z from "zod";

/** Dual-process role this body is certified to fill (docs/engineering/cognition/runtime.md). */
export const EmbodimentClassSchema = z.enum([
	"system1-facet",
	"system2-org-body",
	"specialist",
]);

export const BodyCertificationStatusSchema = z.enum([
	"certified",
	"candidate",
	"experimental",
	"deprecated",
]);
