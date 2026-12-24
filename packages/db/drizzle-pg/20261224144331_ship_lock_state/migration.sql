CREATE TABLE "ship_lock_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true,
	"active" boolean DEFAULT false NOT NULL,
	"ever_granted" boolean DEFAULT false NOT NULL,
	"holders" jsonb DEFAULT '{}' NOT NULL,
	CONSTRAINT "ship_lock_singleton" CHECK ("singleton"),
	CONSTRAINT "ship_lock_rollback_fence" CHECK ("active" OR NOT "ever_granted"),
	CONSTRAINT "ship_lock_holders" CHECK (jsonb_typeof("holders") = 'object' AND ("ever_granted" OR "holders" = '{}'::jsonb))
);
--> statement-breakpoint
INSERT INTO public.ship_lock_state DEFAULT VALUES ON CONFLICT (singleton) DO NOTHING;
