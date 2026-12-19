import * as z from "zod";

// Tedix uses Cloudflare-generated IDs, not custom image paths.
export const CloudflareImageIdSchema = z.string().regex(/^[A-Za-z0-9-]+$/);
