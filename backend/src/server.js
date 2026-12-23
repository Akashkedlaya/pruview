require('dotenv').config()
const app = require('./app')
const { generatePendingNotificationsForAllAdmins } = require('./lib/notifications')

app.listen(process.env.PORT, () => {
  console.log(`✦ Pruview running on http://localhost:${process.env.PORT}`)
})

// Background sweep for time-based notifications (enquiry follow-ups,
// event-tomorrow reminders) — runs independently of anyone having the
// CRM open. The per-request lazy check in GET /api/notifications covers
// the gap between sweeps for whoever's actually looking.
const NOTIFICATION_SWEEP_INTERVAL_MS = 15 * 60 * 1000
setTimeout(() => generatePendingNotificationsForAllAdmins().catch(console.error), 5000)
setInterval(() => generatePendingNotificationsForAllAdmins().catch(console.error), NOTIFICATION_SWEEP_INTERVAL_MS)

// AI Photo Editor preview processing (Phase 3) — off unless explicitly
// enabled. Jobs live in PostgreSQL, so they survive restarts.
if (process.env.EDITOR_PROCESSING_ENABLED === 'true') {
  const { JobRunner } = require('./lib/editor/jobs')
  const runner = new JobRunner()
  runner.start()
  // Phase 8.1 historical import (needs processing too: it validates images).
  const importEngine = require('./lib/editor/import/engine')
  const importRunner = importEngine.enabled() ? new importEngine.ImportRunner() : null
  importRunner?.start()
  const shutdown = () => Promise.all([runner.stop(), importRunner?.stop()]).finally(() => process.exit(0))
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}
