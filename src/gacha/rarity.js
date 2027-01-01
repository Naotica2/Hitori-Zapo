/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * rarity.js — Mapping rarity TCGdex → tier bot, bobot pull, dan nilai gold.
 *
 * Pool gambar diambil dari locale `en` (lengkap), nama dicoba dari locale `id`.
 */

export const TIERS = {
  common:    { icon: '⚪', weight: 0.60, value: 50,    label: 'COMMON' },
  uncommon:  { icon: '🟢', weight: 0.25, value: 150,   label: 'UNCOMMON' },
  rare:      { icon: '🔵', weight: 0.10, value: 500,   label: 'RARE' },
  epic:      { icon: '🟣', weight: 0.04, value: 2000,  label: 'EPIC' },
  legendary: { icon: '🌟', weight: 0.01, value: 10000, label: 'LEGENDARY' }
}

export const TIER_ORDER = ['common', 'uncommon', 'rare', 'epic', 'legendary']

/** Rarity string TCGdex yang masuk ke tiap tier (dicocokkan case-insensitive). */
export const TIER_RARITIES = {
  common: ['common'],
  uncommon: ['uncommon'],
  rare: ['rare'],
  epic: ['double rare', 'rare ace', 'rare holo', 'rare holo v', 'rare holo vmax', 'rare holo vstar'],
  legendary: [
    'ultra rare', 'illustration rare', 'special illustration rare',
    'hyper rare', 'rare secret', 'rare ultra', 'rare rainbow', 'rare shiny'
  ]
}

/** Rarity TCGdex → tier. Null kalau tidak dikenal (kartu dilewati). */
export function tierOf(rarity) {
  const r = String(rarity ?? '').trim().toLowerCase()
  if (!r) return null
  for (const [tier, list] of Object.entries(TIER_RARITIES)) {
    if (list.includes(r)) return tier
  }
  return null
}

/** Varian kartu → multiplier nilai. */
export const VARIANT_MULT = { normal: 1, reverse: 1.5, holo: 2 }

/** Tebak varian dari field `variants` TCGdex. */
export function pickVariant(variants) {
  if (!variants || typeof variants !== 'object') return 'normal'
  if (variants.holo) return 'holo'
  if (variants.reverse) return 'reverse'
  return 'normal'
}

/** Harga jual ke NPC (buyback 60%, sama seperti core/shop.js). */
export function npcPrice(value) {
  return Math.max(1, Math.floor(value * 0.6))
}
