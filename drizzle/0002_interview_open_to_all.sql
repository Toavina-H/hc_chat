ALTER TABLE "interview_sessions" DROP CONSTRAINT "interview_sessions_stelace_application_id_unique";--> statement-breakpoint
CREATE INDEX "interview_sessions_started_idx" ON "interview_sessions" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "interview_sessions" DROP COLUMN "stelace_application_id";