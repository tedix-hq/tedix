/**
 * Connection discovery and account procedures now live in sibling modules:
 * - `connection-instances.ts` manages named accounts and app bindings.
 * - `connection-providers-read.ts` handles provider discovery and settings.
 * - `connection-initiate.ts` lists active connections and starts sign-in.
 * - `connection-tokens.ts` resolves and removes credentials.
 */
export {};
