ALTER TABLE "oauth_authorization" ADD COLUMN "audience" text DEFAULT 'gateway' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "configured" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD COLUMN "audience" text DEFAULT 'gateway' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_authorization" ADD CONSTRAINT "oauth_authorization_audience_check" CHECK ("audience" in ('gateway', 'api'));--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_audience_check" CHECK ("audience" in ('gateway', 'api'));