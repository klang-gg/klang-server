CREATE TYPE "public"."density" AS ENUM('cozy', 'compact');--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "density" "density" DEFAULT 'cozy' NOT NULL;