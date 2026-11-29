import assert from 'node:assert/strict'

const response = await fetch(new URL('/quote?sku=oats&qty=2', process.env.BASE_URL))
assert.equal(response.status, 200)
assert.deepEqual(await response.json(), { sku: 'oats', totalCents: 620 })
console.log('CLI quote for two oats passed')
