SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
ALTER TABLE "public"."provider_execution_attempts" VALIDATE CONSTRAINT "chk_provider_execution_transport";
