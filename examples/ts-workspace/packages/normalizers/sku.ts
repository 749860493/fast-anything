export function canonicalSku(sku: string) {
  return sku.trim().normalize('NFC').toUpperCase();
}
