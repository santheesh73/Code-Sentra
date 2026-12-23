ALTER TYPE "public"."finding_code" ADD VALUE 'MISSING_FAVICON';--> statement-breakpoint
CREATE INDEX "code_edges_from_idx" ON "code_edges" USING btree ("from_id");--> statement-breakpoint
CREATE INDEX "code_edges_to_idx" ON "code_edges" USING btree ("to_id");--> statement-breakpoint
CREATE INDEX "features_snapshot_idx" ON "features" USING btree ("snapshot_id");--> statement-breakpoint
CREATE INDEX "findings_evidence_idx" ON "findings" USING btree ("evidence_id");--> statement-breakpoint
CREATE INDEX "issue_findings_finding_idx" ON "issue_findings" USING btree ("finding_id");--> statement-breakpoint
CREATE INDEX "issues_environment_idx" ON "issues" USING btree ("environment_id") WHERE "issues"."environment_id" is not null;--> statement-breakpoint
CREATE INDEX "issues_first_seen_run_idx" ON "issues" USING btree ("first_seen_run_id");--> statement-breakpoint
CREATE INDEX "issues_last_seen_run_idx" ON "issues" USING btree ("last_seen_run_id");--> statement-breakpoint
CREATE INDEX "issues_resolved_run_idx" ON "issues" USING btree ("resolved_run_id") WHERE "issues"."resolved_run_id" is not null;--> statement-breakpoint
CREATE INDEX "runs_org_created_idx" ON "runs" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "runs_created_idx" ON "runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "runs_requested_by_created_idx" ON "runs" USING btree ("requested_by","created_at") WHERE "runs"."requested_by" is not null;--> statement-breakpoint
CREATE INDEX "runs_unfinished_idx" ON "runs" USING btree ("org_id","created_at") WHERE "runs"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "runs_parent_idx" ON "runs" USING btree ("parent_run_id") WHERE "runs"."parent_run_id" is not null;--> statement-breakpoint
CREATE INDEX "runs_snapshot_idx" ON "runs" USING btree ("snapshot_id") WHERE "runs"."snapshot_id" is not null;--> statement-breakpoint
CREATE INDEX "runs_environment_idx" ON "runs" USING btree ("environment_id") WHERE "runs"."environment_id" is not null;--> statement-breakpoint
CREATE INDEX "traces_finding_idx" ON "traces" USING btree ("finding_id") WHERE "traces"."finding_id" is not null;--> statement-breakpoint
CREATE INDEX "traces_code_node_idx" ON "traces" USING btree ("code_node_id") WHERE "traces"."code_node_id" is not null;