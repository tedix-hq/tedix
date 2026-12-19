import * as z from "zod";

export const FullSha = z.string().regex(/^[0-9a-f]{40}$/);
export const DeploymentSchema = z.object({ url: z.url(), sha: FullSha });
export type Deployment = z.infer<typeof DeploymentSchema>;
