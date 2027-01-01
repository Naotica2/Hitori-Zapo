/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * TCGDEX.js — Client TCGdex (Pokémon TCG) untuk fitur gacha kartu.
 *
 * Catatan penting (hasil verifikasi API):
 *  - Pool diambil dari locale `en` karena locale `id` TIDAK punya gambar
 *    untuk rarity tinggi (Ultra Rare ke atas = 0 gambar).
 *  - Nama kartu dicoba diterjemahkan lewat locale `id`, fallback ke `en`.
 *  - Endpoint list tidak mengirim total count, dan sebagian kartu tanpa `image`,
 *    jadi pool per tier di-cache lokal lalu dipilih acak dari cache.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { downloadUrlBuffer } from '../lib/media.js'
import { TIER_RARITIES } from '../src/gacha/rarity.js'

const UA = 'Hitori-MD/1.0 (WhatsApp Bot)'
const API = 'https://api.tcgdex.net/v2'
const CACHE_DIR = './cache/gacha'
const IMG_DIR = join(CACHE_DIR, 'img')
const POOL_TTL_MS = 24 * 60 * 60 * 1000
const DETAIL_TTL_MS = 7 * 24 * 60 * 60 * 1000

mkdirSync(IMG_DIR, { recursive: true })

async function fetchJson(url, timeoutMs = 15_000) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': UA },
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) {
    const err = new Error(`TCGdex HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function fresh(path, ttlMs) {
  if (!existsSync(path)) return null
  try {
    if (Date.now() - statSync(path).mtimeMs > ttlMs) return null
  } catch {
    return null
  }
  return readJsonFile(path)
}

function writeJsonFile(path, data) {
  try {
    writeFileSync(path, JSON.stringify(data))
  } catch { /* cache gagal tulis = bukan error fatal */ }
}

/** Ambil satu rarity dari locale en, buang kartu tanpa gambar. */
async function fetchRarity(rarity, limit = 60) {
  const url = `${API}/en/cards?rarity=${encodeURIComponent(rarity)}&pagination:itemsPerPage=${limit}`
  const list = await fetchJson(url).catch(() => [])
  if (!Array.isArray(list)) return []
  return list
    .filter((c) => c?.id && c?.image)
    .map((c) => ({ id: c.id, name: c.name, image: c.image, rarity }))
}

/**
 * Pool kartu untuk satu tier gacha.
 * Gabungan semua rarity yang masuk tier itu, di-cache 24 jam.
 */
export async function fetchPool(tier) {
  const cachePath = join(CACHE_DIR, `pool-${tier}.json`)
  const cached = fresh(cachePath, POOL_TTL_MS)
  if (cached?.cards?.length) return cached.cards

  const rarities = TIER_RARITIES[tier] ?? []
  const seen = new Map()
  for (const rarity of rarities) {
    const cards = await fetchRarity(rarity)
    for (const card of cards) if (!seen.has(card.id)) seen.set(card.id, card)
  }

  const cards = [...seen.values()]
  if (cards.length) writeJsonFile(cachePath, { savedAt: Date.now(), cards })
  return cards
}

/** Detail kartu (rarity asli, harga pasar, varian). Cache 7 hari. */
export async function getCardDetail(id) {
  const cachePath = join(CACHE_DIR, `card-${id}.json`)
  const cached = fresh(cachePath, DETAIL_TTL_MS)
  if (cached) return cached

  const detail = await fetchJson(`${API}/en/cards/${encodeURIComponent(id)}`).catch(() => null)
  if (!detail) return null

  // Nama Indonesia kalau tersedia (SV-series punya, era lama biasanya tidak).
  const idName = await fetchJson(`${API}/id/cards/${encodeURIComponent(id)}`)
    .then((d) => d?.name)
    .catch(() => null)

  const card = {
    id: detail.id,
    name: idName || detail.name,
    nameEn: detail.name,
    rarity: detail.rarity,
    image: detail.image,
    set: detail.set ? { id: detail.set.id, name: detail.set.name } : null,
    hp: detail.hp ?? null,
    types: detail.types ?? [],
    variants: detail.variants ?? null,
    market: {
      usd: detail.pricing?.tcgplayer?.normal?.marketPrice ?? null,
      eur: detail.pricing?.cardmarket?.avg ?? null
    }
  }
  writeJsonFile(cachePath, card)
  return card
}

/**
 * Cari URL gambar yang benar-benar ada.
 * `high.png` dulu (kualitas penuh), fallback `low.webp`. Null kalau dua-duanya 404.
 */
export async function resolveImageUrl(imageBase) {
  if (!imageBase) return null
  for (const suffix of ['/high.png', '/low.webp']) {
    const url = `${imageBase}${suffix}`
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(10_000)
      })
      if (res.ok) return url
    } catch { /* coba suffix berikutnya */ }
  }
  return null
}

/**
 * Buffer gambar kartu, cache di disk biar tidak unduh ulang.
 * Null kalau gambar tidak tersedia (kartu harus di-skip oleh pemanggil).
 */
export async function downloadCardImage(card) {
  const safeId = String(card.id).replace(/[^\w.-]/g, '_')
  for (const name of [`${safeId}.png`, `${safeId}.webp`]) {
    const path = join(IMG_DIR, name)
    if (existsSync(path)) {
      try {
        const buf = readFileSync(path)
        if (buf.length) return { buffer: buf, mimetype: name.endsWith('.png') ? 'image/png' : 'image/webp' }
      } catch { /* cache rusak → unduh ulang */ }
    }
  }

  const url = await resolveImageUrl(card.image)
  if (!url) return null

  const buffer = await downloadUrlBuffer(url, { timeout: 25_000 })
  const isPng = buffer.length > 4 && buffer[0] === 0x89 && buffer[1] === 0x50
  writeFileSync(join(IMG_DIR, `${safeId}.${isPng ? 'png' : 'webp'}`), buffer)
  return { buffer, mimetype: isPng ? 'image/png' : 'image/webp' }
}
