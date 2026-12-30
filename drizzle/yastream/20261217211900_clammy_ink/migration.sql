DROP INDEX "idx_stream_provider_id";--> statement-breakpoint
DROP INDEX "idx_subtitle_provider_id";--> statement-breakpoint
DROP INDEX "idx_subtitle_provider_season_episode";--> statement-breakpoint
ALTER TABLE "mkvdrama" ALTER COLUMN "ouo_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "subtitle" ALTER COLUMN "season" SET DEFAULT '1';--> statement-breakpoint
ALTER TABLE "subtitle" ALTER COLUMN "season" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "subtitle" ALTER COLUMN "episode" SET DEFAULT '1';--> statement-breakpoint
ALTER TABLE "subtitle" ALTER COLUMN "episode" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_job_pending_created_at" ON "job" ("created_at") WHERE "status" = 'pending';--> statement-breakpoint
CREATE INDEX "idx_mkvdrama_provider_content_id" ON "mkvdrama" ("provider_content_id");--> statement-breakpoint
CREATE INDEX "idx_provider_content_content_id" ON "provider_content" ("content_id");--> statement-breakpoint
ALTER TABLE "mkvdrama" DROP CONSTRAINT "mkvdrama_provider_content_id_provider_content_id_fkey", ADD CONSTRAINT "mkvdrama_provider_content_id_provider_content_id_fkey" FOREIGN KEY ("provider_content_id") REFERENCES "provider_content"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mkvdrama" DROP CONSTRAINT "mkvdrama_ouo_id_ouo_id_fkey", ADD CONSTRAINT "mkvdrama_ouo_id_ouo_id_fkey" FOREIGN KEY ("ouo_id") REFERENCES "ouo"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_content" DROP CONSTRAINT "provider_content_content_id_content_id_fkey", ADD CONSTRAINT "provider_content_content_id_content_id_fkey" FOREIGN KEY ("content_id") REFERENCES "content"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "stream" DROP CONSTRAINT "stream_provider_content_id_provider_content_id_fkey", ADD CONSTRAINT "stream_provider_content_id_provider_content_id_fkey" FOREIGN KEY ("provider_content_id") REFERENCES "provider_content"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "subtitle" DROP CONSTRAINT "subtitle_provider_content_id_provider_content_id_fkey", ADD CONSTRAINT "subtitle_provider_content_id_provider_content_id_fkey" FOREIGN KEY ("provider_content_id") REFERENCES "provider_content"("id") ON DELETE CASCADE;