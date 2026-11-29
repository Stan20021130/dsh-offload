const items = [
  { sku: 'tea', stock: 5, unitCents: 125 },
  { sku: 'rice', stock: 0, unitCents: 90 },
  { sku: 'oats', stock: 2, unitCents: 310 },
]

export function available() {
  return items.filter((item) => item.stock > 0).map((item) => item.sku)
}

export function quote(sku, quantity) {
  const item = items.find((entry) => entry.sku === sku)
  return item ? { sku, totalCents: item.unitCents * quantity } : undefined
}
