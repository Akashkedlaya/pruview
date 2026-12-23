// Express app (routes + middleware). server.js starts it; tests import it
// directly without listening on a port or starting background jobs.
require('dotenv').config()
const express = require('express')
const cors    = require('cors')

const app = express()
app.use(cors({ origin: process.env.FRONTEND_URL }))
// The AI editor registers thousands of photos per request, so it gets a
// larger JSON limit; this runs first, the global parser then skips it.
app.use('/api/editor', express.json({ limit: '2mb' }))
app.use(express.json())

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'pruview-backend', version : '1.0.0' })
})

app.use('/api/auth',    require('./routes/auth'))
app.use('/api/folders', require('./routes/folders'))
app.use('/api/images',  require('./routes/images'))
app.use('/api/g',       require('./routes/gallery'))
app.use('/api/g',       require('./routes/faces'))
app.use('/api/images',  require('./routes/faceIndex'))
app.use('/api/crm',     require('./routes/crm'))
app.use('/api/users',   require('./routes/users'))
app.use('/api/notifications', require('./routes/notifications'))
app.use('/api/editor/historical', require('./routes/editorHistorical'))   // Phase 8.1 (feature-flagged)
app.use('/api/editor',  require('./routes/editor'))

module.exports = app
