import * as z from "zod";

export const HarnessSubjectKindSchema = z.enum(["tedi", "kernel"]);
export type HarnessSubjectKind = z.infer<typeof HarnessSubjectKindSchema>;
