import { Hono } from 'hono'
import { listBooks, countMembers, isFixedBook } from '../dav/store'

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
