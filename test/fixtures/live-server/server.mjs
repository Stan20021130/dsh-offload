import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { available, quote } from './catalog.mjs'

const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost')
  if (process.env.LIVE_FIXTURE_EVENTS) {
    appendFileSync(process.env.LIVE_FIXTURE_EVENTS, JSON.stringify({
      pid: process.pid, port: server.address().port, path: request.url,
    }) + '\n')
  }
  const body = url.pathname === '/ready' ? { ready: true }
    : url.pathname === '/catalog' ? available()
    : url.pathname === '/quote' ? quote(url.searchParams.get('sku'), Number(url.searchParams.get('qty')))
    : undefined
  response.writeHead(body === undefined ? 404 : 200, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body ?? { error: 'unknown item or route' }))
})
server.listen(Number(process.env.PORT), '127.0.0.1')
