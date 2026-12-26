import { Hono } from 'hono'
import { listBooks, countMembers, isFixedBook, importCards } from '../dav/store'

export const addressBooksRoutes = new Hono()

// GET /api/address-books - what a device needs to connect over CardDAV
addressBooksRoutes.get('/', (c) => {
  return c.json({
    path: '/dav/',
    username: process.env.AUTH_USERNAME || 'admin',
    // True when devices sign in with DAV_PASSWORD rather than the web password
    separatePassword: !!process.env.DAV_PASSWORD,
    addressBooks: listBooks().map(book => ({
      id: book.id,
      name: book.name,
      description: book.description,
      path: `/dav/addressbooks/${encodeURIComponent(book.slug)}/`,
      cards: countMembers(book),
      isSystem: isFixedBook(book),
    })),
  })
})

const MAX_IMPORT_BYTES = 50 * 1024 * 1024

// POST /api/address-books/:id/import - add the cards in a .vcf file (sent as the request body)
addressBooksRoutes.post('/:id/import', async (c) => {
  const book = listBooks().find(b => b.id === parseInt(c.req.param('id')))
  if (!book) return c.json({ error: 'Address book not found' }, 404)

  const tooLarge = () => c.json({ error: 'File is too large (50 MB at most)' }, 413)
  if (parseInt(c.req.header('Content-Length') ?? '0', 10) > MAX_IMPORT_BYTES) return tooLarge()
  const text = await c.req.text()
  if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) return tooLarge()

  const result = importCards(book, text)
  if (result.total === 0) return c.json({ error: 'No contacts found in that file' }, 400)
  return c.json(result)
})
