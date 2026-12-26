import { Hono } from 'hono'
import { listCalendars, countObjects, isFixedCalendar, importCalendar } from '../dav/calendar-store'

export const calendarsRoutes = new Hono()

// GET /api/calendars - the calendars, and what a device needs to connect over CalDAV
calendarsRoutes.get('/', (c) => {
  return c.json({
    path: '/dav/',
    username: process.env.AUTH_USERNAME || 'admin',
    // True when devices sign in with DAV_PASSWORD rather than the web password
    separatePassword: !!process.env.DAV_PASSWORD,
    calendars: listCalendars().map(calendar => ({
      id: calendar.id,
      name: calendar.name,
      color: calendar.color,
      path: `/dav/calendars/${encodeURIComponent(calendar.slug)}/`,
      events: countObjects(calendar),
      isSystem: isFixedCalendar(calendar),
    })),
  })
})

const MAX_IMPORT_BYTES = 50 * 1024 * 1024

// POST /api/calendars/:id/import - add the events in a .ics file (sent as the request body).
// Nothing is mailed to anyone, whoever the events' attendees are.
calendarsRoutes.post('/:id/import', async (c) => {
  const calendar = listCalendars().find(cal => cal.id === parseInt(c.req.param('id')))
  if (!calendar) return c.json({ error: 'Calendar not found' }, 404)

  const tooLarge = () => c.json({ error: 'File is too large (50 MB at most)' }, 413)
  if (parseInt(c.req.header('Content-Length') ?? '0', 10) > MAX_IMPORT_BYTES) return tooLarge()
  const text = await c.req.text()
  if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) return tooLarge()

  const result = importCalendar(calendar, text)
  if (!result || result.total === 0) return c.json({ error: 'No events found in that file' }, 400)
  return c.json(result)
})
