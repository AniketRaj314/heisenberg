# Production operations

Use one writer on the mounted volume. The web app and weekly trigger share
a repository, with separate deployments. Set the weekly service's cron schedule
to `30 12,13 * * 5` and restart policy to Never in Railway. It has no public domain, volume or health check, and
runs `node trigger.js`. Its only application variables are
`WEEKLY_HOST` (the web service's private DNS name) and `WEEKLY_SECRET`
(a reference to the same variable on the web service). The public app port
and private port 8081 must be different.

Deploy the weekly service independently after changes to `weekly/`.
From this project linked to the correct production environment, run
`railway up weekly --path-as-root --service heisenberg-weekly --detach`.
Only upload that directory. Using the repository root would load the web
app's start command and health check. The main app follows GitHub main.

## Cutover

1. Save and verify a private copy of all six data files off the volume.
   Keep the archive outside the repository. A fresh production service
   needs those files in the volume before first boot. Use local development
   with an empty DATA_DIR and no bot token to bootstrap a fresh installation.
2. Start the app with polling and the internal schedule. Confirm deployment
   health, API and MCP authentication, and the status of any catch-up job.
3. Set independent random 32-byte hex values for TELEGRAM_WEBHOOK_SECRET
   and WEEKLY_SECRET. Deploy TELEGRAM_MODE=webhook with Serverless off.
   After polling stops, use Telegram setWebhook once with the public HTTPS
   URL ending in /telegram/webhook, the configured secret_token,
   max_connections=1, allowed_updates=["message"] and drop_pending_updates=false.
   Confirm getWebhookInfo and an authorized inbound message.
4. Deploy the private weekly service. Run it manually, verify a successful
   terminal state and check for duplicate side effects. WEEKLY_CHECK=1
   only checks authenticated reachability. Remove that override for real runs.
   Switch SCHEDULER_MODE to external after checking the trigger.
5. Verify a fresh MCP connection and an authorized Telegram conversation.
   Only then enable Serverless and deploy. Watch Railway deployment status
   until Sleeping, without sending probes. Exercise Telegram, MCP and the
   weekly trigger on separate cold starts. Check the next Friday runs.

The primary and fallback executions happen Friday at 12:30 and 13:30 UTC.
After a missed invocation, startup and successful API, MCP or webhook
requests can recover through Tuesday in Asia/Kolkata. Existing menus take
precedence. The second execution should exit without generating another draft.
Generation and delivery retry separately. At most four failed weekly job
attempts are allowed. Check the failure stage and correct the cause before
restarting exhausted work. Manual generation remains available.

## Storage and failures

The four most recent weekly snapshots in DATA_DIR/snapshots are compressed
JSON objects keyed by filename. They protect against edits, not volume loss.
Keep independent backups. Restrict access to the entire directory, including
operations.json, which can contain pending messages and tool results.
Completed Telegram payloads are removed. Deduplication IDs are pruned after
seven days on the next delivery. An update failing four times is retained
with failed=true for review. Resolve the cause before replaying. With the
app stopped and a backup taken, clear that flag and reset attempts and
retryAt on the affected job only. Preserve its steps and restart the app.
For an exhausted weekly job, reset failures and retryAt within its eligible
window. Never modify live state under the writer.

Telegram does not offer atomic send and local acknowledgement. A crash in
that gap can repeat the last send. Check the chat before a manual retry.
A pending journal write must be recovered by this release before reverting
to a version without journal support.

## Rollback

1. Disable Serverless and redeploy. Suspend the weekly trigger, checking
   that no execution is still active. Remove its schedule from configuration
   if leaving it disabled through future deployments.
2. Drain inbox and weekly work, then remove the webhook with deleteWebhook
   and drop_pending_updates=false. Keep the same bot token and volume.
3. Set TELEGRAM_MODE=polling and SCHEDULER_MODE=internal, deploy, and check
   getWebhookInfo, one authorized command, MCP and the scheduled week.
4. If necessary restore the prior fccf7c3 app release after reconciliation.
   Keep current data. Restore a backup only for confirmed corruption, with
   the writer stopped and a separate copy of newer files for reconciliation.
