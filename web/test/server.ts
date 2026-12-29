import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'

export const server = setupServer(
  http.get('*/api/projects/:id/sessions', () => HttpResponse.json({ items: [] })),
  http.get('*/api/machines/:id/projects', () => HttpResponse.json({ items: [] })),
  http.get('*/api/machines', () => HttpResponse.json({ items: [] })),
)
