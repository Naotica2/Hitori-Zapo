/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * NAOFLIX.js — Multi-source search (Anime, Film, Komik, Akun) + builder deep link HTTPS
 *
 * Prinsip:
 * - Tiap source dibungkus try/catch + timeout. Source gagal tidak menggagalkan source lain.
 * - Hasil konsisten: { type, source, title, link, thumbnail, meta }
 * - Bot HANYA mengirim link https://naoflix.app/open?... (bukan naoflix:// mentah).
 * - Source default user di APK tidak pernah diubah; APK membuka berdasarkan URL source.
 */
import * as cheerio from 'cheerio'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/* ------------------------------------------------------------------ */
/* Konfigurasi (tanpa secret di source)                                */
/* Kredensial Supabase hanya dibaca dari env / .env lokal bot.         */
/* ------------------------------------------------------------------ */

const BOT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function readDotEnvFile(path) {
  const out = {}
  try {
    const raw = fs.readFileSync(path, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const idx = trimmed.indexOf('=')
      if (idx <= 0) continue
      out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim()
    }
  } catch {
    // file .env tidak ada → biarkan kosong
  }
  return out
}

const ENV = { ...readDotEnvFile(join(BOT_ROOT, '.env')), ...process.env }

export const NAOFLIX_CONFIG = {
  appDomain: ENV.NAOFLIX_APP_DOMAIN || 'https://naoflix.app',
  supabase: {
    url: ENV.NAOFLIX_SUPABASE_URL || ENV.SUPABASE_URL || '',
    anonKey: ENV.NAOFLIX_SUPABASE_ANON_KEY || ENV.SUPABASE_ANON_KEY || '',
    profilesTable: 'profiles'
  },
  cacheTtlMs: 5 * 60 * 1000,
  timeoutMs: 9000,
  maxResultsPerSource: 5,
  maxTotalResults: 20,
  domains: {
    otakudesu: 'https://otakudesu.host',
    nimegami: 'https://nimegami.id',
    animelovers: 'https://api.animeverse.id/api/v1',
    lk21: 'https://gudangvape.com',
    lk21Referer: 'https://tv14.lk21official.cc/',
    lk21PosterBase: 'https://poster.assetsy.de/wp-content/uploads/',
    komiku: 'https://komiku.to',
    komikcast: 'https://komikcast.dev',
    mynimeku: 'https://www.mynimeku.com',
    komikindo: 'https://komikindo.to',
    bacakomik: 'https://bacakomik.cx'
  }
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
const DEFAULT_TIMEOUT = NAOFLIX_CONFIG.timeoutMs || 12000
const MAX_PER_SOURCE = NAOFLIX_CONFIG.maxResultsPerSource || 5
const MAX_TOTAL = NAOFLIX_CONFIG.maxTotalResults || 20

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

async function fetchText(url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
      ...headers
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text()
}

async function fetchJson(url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const text = await fetchText(url, {
    headers: { Accept: 'application/json', ...headers },
    timeoutMs
  })
  return JSON.parse(text)
}

function absoluteUrl(base, href) {
  if (!href) return ''
  const raw = String(href).trim()
  if (/^https?:\/\//i.test(raw)) return raw
  if (raw.startsWith('//')) return `https:${raw}`
  try {
    return new URL(raw, base).toString()
  } catch {
    return ''
  }
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/^(Komik|Manga|Manhwa|Manhua)\s+/i, '')
    .trim()
}

/** Decode HTML entity sederhana (judul dari JSON Inertia masih ter-escape). */
function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)))
}

/** Ambil JSON `data-page` (Inertia) dari HTML komikcast.dev. */
function extractInertiaPage(html) {
  const m = /data-page="([^"]+)"/.exec(String(html || ''))
  if (!m) return null
  try {
    return JSON.parse(decodeHtmlEntities(m[1]))
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* Cache (5 menit)                                                     */
/* ------------------------------------------------------------------ */

const cache = new Map()

function getCache(key) {
  const entry = cache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expiry) {
    cache.delete(key)
    return null
  }
  return entry.value
}

function setCache(key, value) {
  if (cache.size > 400) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  cache.set(key, { value, expiry: Date.now() + NAOFLIX_CONFIG.cacheTtlMs })
}

export function clearNaoflixCache() {
  cache.clear()
}

/* ------------------------------------------------------------------ */
/* Concurrency pool                                                    */
/* ------------------------------------------------------------------ */

async function runPool(tasks, limit = 3) {
  const results = new Array(tasks.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const index = cursor++
      try {
        results[index] = { ok: true, value: await tasks[index]() }
      } catch (error) {
        results[index] = { ok: false, error: error?.message || 'unknown error' }
      }
    }
  })
  await Promise.all(workers)
  return results
}

/* ------------------------------------------------------------------ */
/* ANIME SOURCES                                                       */
/* ------------------------------------------------------------------ */

/** Otakudesu (animeindo) — HTML search */
async function searchOtakudesu(query) {
  const base = NAOFLIX_CONFIG.domains.otakudesu
  const html = await fetchText(`${base}/?s=${encodeURIComponent(query)}&post_type=anime`, {
    headers: { Referer: `${base}/` }
  })
  const $ = cheerio.load(html)
  const items = []

  $('ul.chi_anime li, .page li').each((_i, el) => {
    const $li = $(el)
    const a = $li.find('a[href*="/anime/"]').first()
    if (!a.length) return
    const link = absoluteUrl(base, a.attr('href'))
    const title = cleanTitle(
      $li.find('h2').text().trim() || a.text().trim()
    ).replace(/Subtitle Indonesia/i, '')
    if (!title || !link) return

    const poster = absoluteUrl(base, $li.find('img').attr('src') || '')
    const fullText = $li.text()
    const statusMatch = fullText.match(/Status\s*:\s*(Ongoing|Completed|Tamat|Hiatus)/i)
    const ratingMatch = fullText.match(/Rating\s*:\s*([\d.]+)/i)

    items.push({
      type: 'anime',
      source: 'otakudesu',
      title: title.replace(/\s+/g, ' ').trim(),
      link,
      thumbnail: poster,
      meta: {
        kind: 'Anime',
        status: statusMatch?.[1] || '',
        rating: ratingMatch?.[1] || ''
      }
    })
  })

  return items
}

/** Nimegami — HTML search (Next.js cards) */
async function searchNimegami(query) {
  const base = NAOFLIX_CONFIG.domains.nimegami
  const html = await fetchText(`${base}/anime/?q=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  const $ = cheerio.load(html)
  const items = []

  $('article.anime-card').each((_i, el) => {
    const $card = $(el)
    const titleA = $card.find('a.card-title').first()
    const posterA = $card.find('a.poster-link').first()
    const href = posterA.attr('href') || titleA.attr('href') || ''
    const link = absoluteUrl(base, href)
    const title = cleanTitle(
      titleA.text().trim() ||
        posterA.attr('aria-label')?.replace(/^Lihat\s+/i, '').trim() ||
        ''
    )
    if (!title || !link) return

    const img = $card.find('img').first()
    const rawImg = img.attr('src') || img.attr('srcset')?.split(/[\s,]+/)[0] || ''

    items.push({
      type: 'anime',
      source: 'nimegami',
      title,
      link,
      thumbnail: absoluteUrl(base, rawImg),
      meta: {
        kind: $card.find('.format-badge').text().trim() || 'SERIES',
        status: $card
          .find('.ongoing-badge')
          .text()
          .replace(/[\s\n]+/g, ' ')
          .trim(),
        rating: $card.find('.score-badge').text().replace(/[\s\n]+/g, '').trim(),
        episode: $card.find('.card-last-episode strong').text().trim()
      }
    })
  })

  return items
}

/* --- Animelovers (API v3 terenkripsi: X25519 + HKDF + AES-256-CBC) --- */

const AL_BASE = NAOFLIX_CONFIG.domains.animelovers
const AL_V2_PASSPHRASE = 'TIR9cVnmr1rxOqtGIztdGy2UX704PbZ2EHoJAhyeojolU3IZxZ4YEaPQcawSXvLq'
const AL_HKDF_INFO = 'anilovers-enc-session-v3'

function alEvpKeyIv(passphrase, salt) {
  const passBytes = Buffer.from(passphrase, 'utf8')
  const chunks = []
  let prev = Buffer.alloc(0)
  let total = 0
  while (total < 48) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, passBytes, salt])).digest()
    chunks.push(prev)
    total += prev.length
  }
  const buf = Buffer.concat(chunks)
  return { key: buf.subarray(0, 32), iv: buf.subarray(32, 48) }
}

function alEncrypt(passphrase, plaintext) {
  const salt = crypto.randomBytes(8)
  const { key, iv } = alEvpKeyIv(passphrase, salt)
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from('Salted__'), salt, ct]).toString('base64')
}

function alDecrypt(passphrase, payload) {
  try {
    const raw = Buffer.from(String(payload || '').trim(), 'base64')
    if (raw.length < 32 || raw.subarray(0, 8).toString('latin1') !== 'Salted__') return null
    const salt = raw.subarray(8, 16)
    const ct = raw.subarray(16)
    const { key, iv } = alEvpKeyIv(passphrase, salt)
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv)
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

let alSession = null

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

function x25519PublicKeyFromRaw(raw) {
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki'
  })
}

async function alCreateSession() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const clientPub = Buffer.from(spki.subarray(spki.length - 32))

  const body = alEncrypt(AL_V2_PASSPHRASE, JSON.stringify({ client_public_key: clientPub.toString('base64') }))
  const res = await fetch(`${AL_BASE}/auth/handshake`, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'X-Enc-Ver': '2',
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body,
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT)
  })
  const text = await res.text()
  const plain = alDecrypt(AL_V2_PASSPHRASE, text)
  let handshake = null
  try {
    handshake = JSON.parse(plain ?? text)
  } catch {
    throw new Error(`Handshake Anime Lovers gagal (HTTP ${res.status})`)
  }
  if (!handshake?.success || !handshake?.data?.session_id || !handshake?.data?.server_public_key) {
    throw new Error(handshake?.error?.message || 'Handshake Anime Lovers gagal')
  }

  const serverPub = Buffer.from(handshake.data.server_public_key, 'base64')
  const shared = crypto.diffieHellman({
    privateKey,
    publicKey: x25519PublicKeyFromRaw(serverPub)
  })
  const salt = Buffer.concat([clientPub, serverPub])
  const derived = Buffer.from(crypto.hkdfSync('sha256', shared, salt, AL_HKDF_INFO, 32))

  return {
    sessionId: String(handshake.data.session_id),
    passphrase: derived.toString('base64'),
    expiresAt: (Number(handshake.data.expires_at) || Math.floor(Date.now() / 1000) + 86400) * 1000
  }
}

async function alGetSession(force = false) {
  if (!force && alSession && alSession.expiresAt - Date.now() > 120000) return alSession
  alSession = await alCreateSession()
  return alSession
}

async function alRequest(path) {
  const execOnce = async (session) => {
    const res = await fetch(`${AL_BASE}${path}`, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json',
        'X-Enc-Ver': '3',
        'X-Enc-Session': session.sessionId
      },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT)
    })
    const text = await res.text()
    const plain = alDecrypt(session.passphrase, text)
    let parsed = null
    try {
      parsed = JSON.parse(plain ?? text)
    } catch {
      parsed = null
    }
    return { status: res.status, parsed }
  }

  let session = await alGetSession(false)
  let { status, parsed } = await execOnce(session)

  if (status === 428 || parsed?.error?.code === 'ENC_SESSION_REQUIRED') {
    alSession = null
    session = await alGetSession(true)
    ;({ status, parsed } = await execOnce(session))
  }

  if (!parsed) throw new Error(`Respons Anime Lovers tidak valid (HTTP ${status})`)
  if (parsed?.success === false) {
    throw new Error(parsed?.error?.message || 'Anime Lovers request gagal')
  }
  return parsed?.data ?? parsed
}

async function searchAnimelovers(query) {
  const list = await alRequest(`/series?search=${encodeURIComponent(query)}&limit=${MAX_PER_SOURCE * 2}`)
  const arr = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : []
  return arr.map((item) => {
    const slug = String(item?.url || item?.id || '').trim()
    if (!slug || !item?.judul) return null
    return {
      type: 'anime',
      source: 'animelovers',
      title: cleanTitle(item.judul),
      link: `animelovers://detail/${slug}`,
      thumbnail: item.cover || '',
      meta: {
        kind: item.type || 'Anime',
        status: item.status || '',
        rating: item.score ? String(item.score) : ''
      }
    }
  }).filter(Boolean)
}

/* ------------------------------------------------------------------ */
/* FILM SOURCES                                                        */
/* ------------------------------------------------------------------ */

const LK21_LOW_PRIORITY_RE =
  /\b(live on stage|behind the scenes|making of|the phenomenon|recap)\b/i

function parseLk21TitleParts(rawTitle) {
  const withoutTrailingMeta = String(rawTitle || '')
    .replace(/\s*-\s*Series\s*$/i, '')
    .replace(/\s*\(\d{4}\)\s*$/g, '')
    .trim()

  const parenAliases = []
  const matches = withoutTrailingMeta.match(/\(([^)]+)\)/g) || []
  for (const m of matches) {
    const inner = m.slice(1, -1).trim()
    if (!inner || /^\d{4}$/.test(inner)) continue
    parenAliases.push(inner)
  }

  const mainTitle = withoutTrailingMeta
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return { mainTitle, parenAliases }
}

function scoreLk21Title(rawTitle, referenceQueries) {
  const { mainTitle, parenAliases } = parseLk21TitleParts(rawTitle)
  const mainKey = normalizeCompareKey(mainTitle)
  const mainCompact = mainKey.replace(/\s+/g, '')
  const mainWords = mainKey ? mainKey.split(' ') : []
  const fullKey = normalizeCompareKey([mainTitle, ...parenAliases].join(' '))
  const fullWordsSet = new Set(fullKey ? fullKey.split(' ') : [])

  let best = 0
  for (const ref of referenceQueries) {
    const refKey = normalizeCompareKey(ref)
    if (!refKey) continue
    const refCompact = refKey.replace(/\s+/g, '')
    const refWords = refKey.split(' ').filter(Boolean)

    if (mainKey === refKey || (refCompact.length >= 4 && mainCompact === refCompact)) {
      best = Math.max(best, 120)
      continue
    }

    let matchedParen = false
    for (const alias of parenAliases) {
      const aKey = normalizeCompareKey(alias)
      if (!aKey) continue
      if (aKey === refKey) {
        best = Math.max(best, 105)
        matchedParen = true
      } else if (aKey.startsWith(`${refKey} `)) {
        best = Math.max(best, 65)
        matchedParen = true
      }
    }
    if (matchedParen && best >= 105) continue

    if (mainKey.startsWith(`${refKey} `)) {
      const extraPenalty = Math.min(18, Math.max(0, mainWords.length - refWords.length) * 3)
      best = Math.max(best, 82 - extraPenalty)
      continue
    }

    if (mainKey.includes(refKey)) {
      const extraPenalty = Math.min(18, Math.max(0, mainWords.length - refWords.length) * 3)
      best = Math.max(best, 52 - extraPenalty)
      continue
    }

    if (refWords.length > 0 && fullWordsSet.size > 0) {
      let hits = 0
      for (const w of refWords) {
        if (fullWordsSet.has(w)) hits += 1
      }
      const cov = hits / refWords.length
      if (cov > 0) best = Math.max(best, Math.round(cov * 40))
    }
  }

  const userAskedLowPri = referenceQueries.some((r) => LK21_LOW_PRIORITY_RE.test(r))
  if (!userAskedLowPri && LK21_LOW_PRIORITY_RE.test(rawTitle)) {
    best -= 22
  }

  return best
}

function rankLk21Items(items, referenceQueries) {
  if (!items.length) return { ranked: [], topScore: 0 }
  const scored = items.map((item, idx) => ({
    item,
    score: scoreLk21Title(item.title, referenceQueries),
    idx
  }))
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
  return { ranked: scored.map((s) => s.item), topScore: scored[0]?.score ?? 0 }
}

async function fetchLk21Page(query, page) {
  const base = NAOFLIX_CONFIG.domains.lk21
  const posterBase = NAOFLIX_CONFIG.domains.lk21PosterBase
  const json = await fetchJson(
    `${base}/search.php?s=${encodeURIComponent(query)}&page=${page}`,
    { headers: { Referer: NAOFLIX_CONFIG.domains.lk21Referer } }
  )

  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.items) ? json.items : []
  const totalPages = Number(json?.totalPages || json?.total_pages || 1) || 1
  const items = list
    .filter((item) => item?.title && (item.slug || item.id))
    .map((item) => {
      const poster = String(item.poster || '')
      const isTV = item.type === 'series' || item.season
      return {
        type: 'film',
        source: 'lk21',
        title: String(item.title).trim(),
        link: `${NAOFLIX_CONFIG.appDomain}/open?type=film&source=lk21&id=${encodeURIComponent(item.slug || item.id)}`,
        thumbnail: /^https?:\/\//i.test(poster)
          ? poster
          : poster
            ? `${posterBase}${poster.replace(/^\/+/, '')}`
            : '',
        meta: {
          id: String(item.slug || item.id),
          isTV,
          year: String(item.year || ''),
          rating: String(item.rating || ''),
          quality: String(item.quality || '')
        }
      }
    })
  return { items, totalPages }
}

/** LK21 lewat API pencarian gudangvape (deep search ala APK) */
async function searchLk21(query) {
  const cleaned = normalizeSearchText(query)
  if (!cleaned) return []

  const referenceQueries = [cleaned]
  let combined = []
  let page = 1
  let totalPages = 1
  let topScore = 0
  const MAX_SEARCH_PAGES = 6

  while (page <= MAX_SEARCH_PAGES) {
    const { items, totalPages: pages } = await fetchLk21Page(cleaned, page)
    totalPages = pages
    if (!items.length) break
    combined = combined.concat(items)
    const { topScore: score } = rankLk21Items(combined, referenceQueries)
    topScore = score
    // sudah ketemu judul yang cocok persis → berhenti scan halaman
    if (topScore >= 120) break
    if (page >= totalPages) break
    page += 1
  }

  return rankLk21Items(combined, referenceQueries).ranked
}

/* ------------------------------------------------------------------ */
/* COMIC SOURCES                                                       */
/* ------------------------------------------------------------------ */

/** Resolver devalue SvelteKit (__data.json) */
function resolveDevalue(data) {
  const used = new Map()
  const resolve = (value, depth = 0) => {
    if (depth > 40) return null
    if (typeof value === 'number') {
      if (value < 0) return undefined
      if (value >= data.length) return value
      if (used.has(value)) return used.get(value)
      const val = data[value]
      if (Array.isArray(val)) {
        const arr = []
        used.set(value, arr)
        for (const x of val) arr.push(resolve(x, depth + 1))
        return arr
      }
      if (val && typeof val === 'object') {
        const obj = {}
        used.set(value, obj)
        for (const key of Object.keys(val)) {
          if (key.startsWith('$')) continue
          obj[key] = resolve(val[key], depth + 1)
        }
        return obj
      }
      used.set(value, val)
      return val
    }
    if (Array.isArray(value)) return value.map((x) => resolve(x, depth + 1))
    if (value && typeof value === 'object') {
      const obj = {}
      for (const key of Object.keys(value)) {
        if (key.startsWith('$')) continue
        obj[key] = resolve(value[key], depth + 1)
      }
      return obj
    }
    return value
  }
  return resolve(0)
}

/** Komiku — SvelteKit search endpoint */
async function searchKomiku(query) {
  const base = NAOFLIX_CONFIG.domains.komiku
  const json = await fetchJson(`${base}/search/__data.json?q=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  const nodes = Array.isArray(json?.nodes) ? json.nodes : []
  let root = null
  for (const node of nodes) {
    if (node?.type !== 'data' || !Array.isArray(node.data)) continue
    root = resolveDevalue(node.data)
  }
  const items = Array.isArray(root?.result?.items) ? root.result.items : []

  return items
    .filter((item) => item?.slug && item?.title)
    .map((item) => {
      const variants = item.thumbnail?.variants || {}
      const thumb =
        variants.w640 ||
        variants.w600 ||
        variants.w400 ||
        variants.w358 ||
        Object.values(variants)[0] ||
        item.thumbnail?.url ||
        item.thumbnail?.src ||
        ''
      const typeRaw = String(item?.type?.name || item?.type || '').toLowerCase()
      const kind = typeRaw.includes('manhwa')
        ? 'Manhwa'
        : typeRaw.includes('manhua')
          ? 'Manhua'
          : 'Manga'
      return {
        type: 'comic',
        source: 'komiku',
        title: cleanTitle(item.title),
        link: `${base}/manga/${item.slug}`,
        thumbnail: absoluteUrl(base, thumb),
        meta: {
          kind,
          chapter: item.latest_chapter?.number ? `Chapter ${item.latest_chapter.number}` : '',
          status: item.status?.name || '',
          genres: Array.isArray(item.genres)
            ? item.genres.map((g) => g?.name).filter(Boolean).join(', ')
            : ''
        }
      }
    })
}

/** Komikcast — situs baru komikcast.dev (Laravel + Inertia, tanpa REST API) */
async function searchKomikcast(query) {
  const base = NAOFLIX_CONFIG.domains.komikcast
  const html = await fetchText(`${base}/manga?search=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  const page = extractInertiaPage(html)
  const raw = page?.props?.mangas
  const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : []

  return list
    .filter((item) => item?.title && item?.slug)
    .map((item) => {
      const rawType = String(item.type || 'Manga').toLowerCase()
      const kind = rawType.includes('manhwa')
        ? 'Manhwa'
        : rawType.includes('manhua')
          ? 'Manhua'
          : 'Manga'
      return {
        type: 'comic',
        source: 'komikcast',
        title: cleanTitle(decodeHtmlEntities(item.title)),
        link: `${base}/manga/${item.slug}`,
        thumbnail: absoluteUrl(base, item.poster || ''),
        meta: {
          kind,
          status: item.status || '',
          chapter: item.last_chapter?.chapter_number ? String(item.last_chapter.chapter_number) : ''
        }
      }
    })
}

/** MyNimeku — HTML search */
async function searchMynimeku(query) {
  const base = NAOFLIX_CONFIG.domains.mynimeku
  const html = await fetchText(`${base}/?s=${encodeURIComponent(query)}&post_type=komik`, {
    headers: { Referer: `${base}/` }
  })
  const $ = cheerio.load(html)
  const items = []

  $('article.mynimeku-search-feed__item').each((_i, el) => {
    const $el = $(el)
    const coverLink = $el.find('a.mynimeku-search-feed__cover')
    const href = coverLink.attr('href') || ''
    let link = absoluteUrl(base, href)
    const title = cleanTitle($el.find('a.mynimeku-search-feed__series-title').text().trim())
    if (!title || !link) return
    if (!/\/(komik|series)\//.test(link)) return
    // Halaman /series/<slug> tidak memuat daftar chapter; yang valid /komik/<slug>
    link = link.replace(/\/series\//, '/komik/')

    const imgEl = coverLink.find('img')
    const rawType = $el.find('span.mynimeku-search-feed__type').text().trim().toUpperCase()
    const kind = rawType.includes('MANHWA')
      ? 'Manhwa'
      : rawType.includes('MANHUA')
        ? 'Manhua'
        : 'Manga'

    items.push({
      type: 'comic',
      source: 'mynimeku',
      title,
      link,
      thumbnail: absoluteUrl(
        base,
        imgEl.attr('data-lazy-src') || imgEl.attr('data-src') || imgEl.attr('src') || ''
      ),
      meta: {
        kind,
        status: $el.find('span.mynimeku-search-feed__status').text().trim()
      }
    })
  })

  return items
}

/** Komikindo — HTML search (k3-card) */
async function searchKomikindo(query) {
  const base = NAOFLIX_CONFIG.domains.komikindo
  const html = await fetchText(`${base}/komik/?s=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  const $ = cheerio.load(html)
  const items = []

  // Markup baru komikindo.to: <a class="bookcard" href="/komik/slug/">
  $('a.bookcard').each((_i, el) => {
    const $el = $(el)
    const link = absoluteUrl(base, $el.attr('href') || '')
    const title = cleanTitle(
      $el.find('h3').first().text().trim() || $el.find('img').first().attr('alt') || ''
    )
    if (!title || !link) return

    const image = $el.find('img').first().attr('src') || ''
    const badge = $el.find('.cover-frame span').first().text().trim()
    const info = $el.children('div').last().text().trim()

    items.push({
      type: 'comic',
      source: 'komikindo',
      title,
      link,
      thumbnail: absoluteUrl(base, image),
      meta: {
        kind: badge || 'Manga',
        status: info
      }
    })
  })

  if (items.length) return items

  // Markup lama (.k3-card)
  $('.k3-card').each((_i, el) => {
    const $el = $(el)
    const a = $el.find('a.k3-picture, a[href*="/komik/"]').first()
    const link = absoluteUrl(base, a.attr('href') || '')
    const title = cleanTitle(
      a.attr('title') ||
        $el.find('.k3-title, .k3-name, h3, h4').first().text().trim() ||
        $el.find('img').first().attr('alt') ||
        ''
    )
    if (!title || !link) return

    let image =
      $el.find('img').first().attr('data-lazy-src') ||
      $el.find('img').first().attr('data-src') ||
      $el.find('img').first().attr('src') ||
      ''
    if (String(image).startsWith('data:')) image = ''
    if (String(image).includes('?resize')) image = String(image).split('?')[0]

    const typeRaw = [
      $el.attr('data-kind') || '',
      $el.find('.k3-pill').first().text() || '',
      $el.find('.typez, .typeflag').text() || ''
    ].join(' ')
    const kind = /manhwa/i.test(typeRaw)
      ? 'Manhwa'
      : /manhua/i.test(typeRaw)
        ? 'Manhua'
        : 'Manga'

    items.push({
      type: 'comic',
      source: 'komikindo',
      title,
      link,
      thumbnail: absoluteUrl(base, image),
      meta: {
        kind,
        chapter: $el.find('.k3-chapter, .lsch a, .epxs').first().text().trim()
      }
    })
  })

  return items
}

/** CGBUM — HTML search (.comic-card) */
async function searchCgbum(query) {
  const base = 'https://cgbum.com'
  const html = await fetchText(`${base}/cari?q=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  if (/Just a moment/i.test(html)) throw new Error('Cloudflare challenge')
  const $ = cheerio.load(html)
  const items = []

  $('.comic-card').each((_i, el) => {
    const $el = $(el)
    const a = $el.find('.comic-card-title a').first()
    const coverA = $el.find('.comic-card-cover').first()
    const href = a.attr('href') || coverA.attr('href') || ''
    const link = absoluteUrl(base, href)
    const img = $el.find('.comic-card-cover img').first()
    const title = cleanTitle(a.text().trim() || img.attr('alt') || '')
    if (!title || !link) return

    let image = img.attr('src') || img.attr('data-src') || ''
    if (String(image).startsWith('data:')) image = ''

    items.push({
      type: 'comic',
      source: 'cgbum',
      title,
      link,
      thumbnail: absoluteUrl(base, image),
      meta: {
        kind: $el.find('.badge-type-text').first().text().trim() || 'Comic',
        chapter: $el.find('.comic-card-chapter a').first().text().trim().replace(/^Ch\.?\s*/i, '')
      }
    })
  })

  return items
}

/** Bacakomik — HTML search (.animepost) */
async function searchBacakomik(query) {
  const base = NAOFLIX_CONFIG.domains.bacakomik
  const html = await fetchText(`${base}/?s=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  const $ = cheerio.load(html)
  const items = []

  $('.animepost').each((_i, el) => {
    const $el = $(el)
    const a = $el.find('a').first()
    const link = absoluteUrl(base, a.attr('href') || '')
    const title = cleanTitle(
      a.attr('title') || $el.find('.tt h4, .tt').text().trim() || a.text().trim()
    )
    if (!title || !link) return

    const imgEl = $el.find('img')
    const rawImg =
      imgEl.attr('data-lazy-src') || imgEl.attr('data-src') || imgEl.attr('src') || ''
    const rawType =
      $el.find('.typeflag').attr('class')?.replace('typeflag', '').trim() ||
      $el.find('.typearm').text().trim()
    const kind = /manhwa/i.test(rawType) ? 'Manhwa' : /manhua/i.test(rawType) ? 'Manhua' : 'Manga'

    items.push({
      type: 'comic',
      source: 'bacakomik',
      title,
      link,
      thumbnail: absoluteUrl(base, rawImg),
      meta: {
        kind,
        chapter:
          $el.find('.lsch a').text().replace(/\s+/g, ' ').trim() ||
          $el.find('.adds .epx, .epxs').text().trim()
      }
    })
  })

  return items
}

/** Shinigami — API manga */
async function searchShinigami(query) {
  const json = await fetchJson(
    `https://api.shinigami.io/v1/manga/list?q=${encodeURIComponent(query)}&limit=12&offset=0&sort=latest&sort_order=desc`,
    {
      headers: {
        Origin: 'https://s1.shinigami.mx',
        Referer: 'https://s1.shinigami.mx/'
      }
    }
  )
  const list = Array.isArray(json?.data) ? json.data : []
  return list
    .filter((item) => item?.title && item?.manga_id)
    .map((item) => {
      const typeName = item.taxonomy?.Format?.[0]?.name || 'Manhwa'
      const chapterNum = item.latest_chapter_number
      return {
        type: 'comic',
        source: 'shinigami',
        title: cleanTitle(item.title),
        link: `shinigami://detail/${item.manga_id}`,
        thumbnail: item.cover_portrait_url || item.cover_image_url || '',
        meta: {
          kind: typeName,
          chapter: chapterNum ? `Chapter ${chapterNum}` : ''
        }
      }
    })
}

/** Luvyaa — HTML search (.bsx) */
async function searchLuvyaa(query) {
  const base = 'https://v6.luvyaa.co'
  const html = await fetchText(`${base}/page/1/?s=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  if (/Just a moment/i.test(html) || (html.length < 20000 && !html.includes('bsx'))) {
    throw new Error('diblokir Cloudflare')
  }
  const $ = cheerio.load(html)
  const items = []

  $('.bsx').each((_i, el) => {
    const $el = $(el)
    const a = $el.find('a').first()
    const href = a.attr('href') || ''
    const title = cleanTitle(a.attr('title') || $el.find('.tt').text().trim())
    const slug = href.replace(/\/$/, '').split('/').pop() || ''
    if (!title || !slug) return

    let image =
      $el.find('img').attr('data-lazy-src') ||
      $el.find('img').attr('data-src') ||
      $el.find('img').attr('src') ||
      ''
    if (String(image).includes('?resize')) image = String(image).split('?')[0]

    const typeRaw = $el.find('.type').attr('class') || ''
    const kind = typeRaw.includes('Manhwa')
      ? 'Manhwa'
      : typeRaw.includes('Manhua')
        ? 'Manhua'
        : 'Manga'

    items.push({
      type: 'comic',
      source: 'luvyaa',
      title,
      link: `luvyaa://detail/${slug}`,
      thumbnail: image,
      meta: {
        kind,
        chapter: $el.find('.epxs').text().trim()
      }
    })
  })

  return items
}

/* ------------------------------------------------------------------ */
/* AKUN (Supabase profiles)                                            */
/* ------------------------------------------------------------------ */

async function searchAccounts(query) {
  const { url, anonKey, profilesTable } = NAOFLIX_CONFIG.supabase
  if (!url || !anonKey) throw new Error('Supabase belum dikonfigurasi')

  // Sanitasi: buang karakter yang merusak filter PostgREST
  const safe = String(query).replace(/[,()*%\\"'`]/g, ' ').trim()
  if (!safe) return []

  const filter = `(username.ilike.*${safe}*,display_name.ilike.*${safe}*)`
  const endpoint =
    `${url.replace(/\/$/, '')}/rest/v1/${profilesTable}` +
    `?select=id,username,display_name,avatar_url,level` +
    `&or=${encodeURIComponent(filter)}&limit=${MAX_PER_SOURCE}`

  const rows = await fetchJson(endpoint, {
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` }
  })
  if (!Array.isArray(rows)) return []

  return rows
    .filter((row) => row?.id && (row.username || row.display_name))
    .map((row) => ({
      type: 'user',
      source: 'naoflix',
      title: row.display_name || row.username,
      link: `https://naoflix.app/open?type=user&userId=${encodeURIComponent(row.id)}`,
      thumbnail: row.avatar_url || '',
      meta: {
        userId: String(row.id),
        username: row.username || '',
        level: String(row.level ?? '')
      }
    }))
}

/* ------------------------------------------------------------------ */
/* Registry & orchestrator                                             */
/* ------------------------------------------------------------------ */

export const SOURCES = {
  anime: {
    otakudesu: searchOtakudesu,
    nimegami: searchNimegami,
    animelovers: searchAnimelovers
  },
  film: {
    lk21: searchLk21
  },
  comic: {
    komiku: searchKomiku,
    komikcast: searchKomikcast,
    mynimeku: searchMynimeku,
    komikindo: searchKomikindo,
    bacakomik: searchBacakomik,
    shinigami: searchShinigami,
    luvyaa: searchLuvyaa,
    cgbum: searchCgbum
  },
  user: {
    naoflix: searchAccounts
  }
}

/** Kategori yang dikenali + aliasnya */
export const CATEGORY_ALIASES = {
  anime: 'anime',
  film: 'film',
  movie: 'film',
  movies: 'film',
  komik: 'comic',
  comic: 'comic',
  comics: 'comic',
  manga: 'comic',
  akun: 'user',
  user: 'user',
  users: 'user',
  profile: 'user'
}

export const SOURCE_ALIASES = {
  otakudesu: { type: 'anime', source: 'otakudesu' },
  animeindo: { type: 'anime', source: 'otakudesu' },
  nimegami: { type: 'anime', source: 'nimegami' },
  animelovers: { type: 'anime', source: 'animelovers' },
  al: { type: 'anime', source: 'animelovers' },
  lk21: { type: 'film', source: 'lk21' },
  komiku: { type: 'comic', source: 'komiku' },
  komikcast: { type: 'comic', source: 'komikcast' },
  mynimeku: { type: 'comic', source: 'mynimeku' },
  komikindo: { type: 'comic', source: 'komikindo' },
  bacakomik: { type: 'comic', source: 'bacakomik' },
  shinigami: { type: 'comic', source: 'shinigami' },
  luvyaa: { type: 'comic', source: 'luvyaa' },
  cgbum: { type: 'comic', source: 'cgbum' },
  cg: { type: 'comic', source: 'cgbum' }
}

export const TYPE_LABELS = {
  anime: 'Anime',
  film: 'Film',
  comic: 'Komik',
  user: 'Akun'
}

/* ------------------------------------------------------------------ */
/* Relevansi judul + alias bilingual (ditiru dari app NaoFlix)         */
/* ------------------------------------------------------------------ */

function normalizeSearchText(text) {
  return String(text || '')
    .replace(/[\u2018\u2019\u02BC`]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[[\]【】]/g, ' ')
    .replace(/[●★☆◎]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeCompareKey(text) {
  return normalizeSearchText(text)
    .toLowerCase()
    .replace(/'/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function computeTokenCoverage(queryText, candidateText) {
  const qWords = normalizeCompareKey(queryText).split(' ').filter(Boolean)
  const cWords = normalizeCompareKey(candidateText).split(' ').filter(Boolean)
  if (!qWords.length || !cWords.length) return 0
  const cSet = new Set(cWords)
  let matched = 0
  for (const w of qWords) {
    if (cSet.has(w)) matched += 1
  }
  return matched / qWords.length
}

function extractConciseTitle(title) {
  const cleaned = normalizeSearchText(title).replace(/\.+$/, '').trim()
  if (!cleaned) return undefined
  const beforeSub = cleaned.split(/:\s+|\s+[-–—]\s+|\s+[;(]/)[0]?.trim() || ''
  if (beforeSub.length >= 4 && beforeSub.toLowerCase() !== cleaned.toLowerCase()) {
    return beforeSub
  }
  const withoutSeason = cleaned
    .replace(
      /\s+(?:season\s*\d+|part\s*\d+|\d+(?:st|nd|rd|th)\s+season|final\s+season|bd|sub\s+indo)$/i,
      ''
    )
    .trim()
  if (withoutSeason.length >= 4 && withoutSeason.toLowerCase() !== cleaned.toLowerCase()) {
    return withoutSeason
  }
  const words = cleaned.split(/\s+/)
  if (words.length > 4) return words.slice(0, 3).join(' ')
  return undefined
}

const STRONG_MATCH_SCORE = 2.4

function scoreResultRelevance(resultTitle, referenceTitles) {
  const titleKey = normalizeCompareKey(resultTitle)
  if (!titleKey) return 0
  const titleWords = titleKey.split(' ').filter(Boolean)

  let bestScore = 0
  for (const ref of referenceTitles) {
    const refKey = normalizeCompareKey(ref)
    if (!refKey) continue
    const refWords = refKey.split(' ').filter(Boolean)

    if (titleKey === refKey) return 3.5
    if (titleKey.startsWith(`${refKey} `)) {
      bestScore = Math.max(bestScore, 3.0)
      continue
    }
    const paddedTitle = ` ${titleKey} `
    const paddedRef = ` ${refKey} `
    if (paddedTitle.includes(paddedRef) || paddedRef.includes(paddedTitle)) {
      const ratio = titleWords.length > 0 ? refWords.length / titleWords.length : 0
      bestScore = Math.max(
        bestScore,
        ratio >= 0.65 || paddedRef.includes(paddedTitle) ? 2.6 : 1.8
      )
      continue
    }

    const cov = computeTokenCoverage(refKey, titleKey)
    const revCov = titleWords.length > 0 ? (cov * refWords.length) / titleWords.length : 0
    if (cov >= 0.85 && revCov >= 0.45) {
      bestScore = Math.max(bestScore, 2.4 + cov * 0.2)
    } else if (cov >= 0.55) {
      bestScore = Math.max(bestScore, 1 + cov * 0.5)
    }
  }
  return bestScore
}

function countStrongMatches(items, referenceTitles) {
  let count = 0
  for (const item of items) {
    if (scoreResultRelevance(item.title, referenceTitles) >= STRONG_MATCH_SCORE) count += 1
  }
  return count
}

function mergeAndRankResults(lists, referenceTitles, getItemKey = (item) => item.title) {
  const seen = new Set()
  const combined = []
  let seq = 0
  for (const list of lists) {
    for (const item of list) {
      const key = (getItemKey(item) || item.title || '').trim().toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      const rel = scoreResultRelevance(item.title, referenceTitles)
      const tier = rel >= STRONG_MATCH_SCORE ? 3 : rel >= 1.5 ? 2 : rel >= 1 ? 1 : 0
      combined.push({ item, tier, idx: seq++ })
    }
  }
  combined.sort((a, b) => (b.tier !== a.tier ? b.tier - a.tier : a.idx - b.idx))
  return combined.map((entry) => entry.item)
}

/* ---- Alias bilingual via AniList (English <-> Romaji/Japanese) ---- */

const ANILIST_ENDPOINT = 'https://graphql.anilist.co'
const ALIAS_CACHE_TTL_MS = 30 * 60 * 1000
const aliasCache = new Map()

const ALIAS_QUERY = `
query ($search: String, $type: MediaType) {
  Page(perPage: 8) {
    media(search: $search, type: $type, sort: POPULARITY_DESC) {
      format
      popularity
      countryOfOrigin
      title {
        romaji
        english
        native
      }
      synonyms
    }
  }
}`

function isLatinSearchCandidate(text) {
  const cleaned = normalizeSearchText(text)
  if (cleaned.length < 2) return false
  if (
    /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f]/.test(
      cleaned
    )
  ) {
    return false
  }
  if (/\?\?+/.test(cleaned)) return false
  return /[a-zA-Z0-9]/.test(cleaned)
}

function cleanCandidateTitle(raw) {
  if (!raw) return undefined
  const cleaned = normalizeSearchText(raw).replace(/\.+$/, '').trim()
  return isLatinSearchCandidate(cleaned) ? cleaned : undefined
}

function formatWeight(format) {
  const f = String(format || '').toUpperCase()
  if (f === 'TV') return 10
  if (f === 'TV_SHORT') return 6
  if (f === 'MOVIE') return 8
  if (f === 'OVA' || f === 'ONA') return 5
  if (f === 'SPECIAL') return 2
  return 0
}

function scoreMediaForQuery(media, queryKey) {
  const candidates = [
    normalizeCompareKey(media?.title?.romaji || ''),
    normalizeCompareKey(media?.title?.english || '')
  ].filter(Boolean)
  let textScore = 0
  for (const key of candidates) {
    if (key === queryKey) textScore = Math.max(textScore, 100)
    else if (key.startsWith(queryKey)) textScore = Math.max(textScore, 82)
    else if (key.includes(queryKey)) textScore = Math.max(textScore, 62)
    else textScore = Math.max(textScore, Math.round(computeTokenCoverage(queryKey, key) * 45))
  }
  const romaji = media?.title?.romaji || ''
  const hasJunk = /[●★☆◎]/.test(romaji) || /\?\?/.test(romaji)
  const popBoost = Math.log10((media?.popularity || 0) + 10) * 18
  return textScore + popBoost + formatWeight(media?.format) - (hasJunk ? 45 : 0)
}

function buildAliasResolution(rawQuery, mediaList, mediaType) {
  const queryKey = normalizeCompareKey(rawQuery)
  const ranked = [...mediaList].sort(
    (a, b) =>
      scoreMediaForQuery(b, queryKey) - scoreMediaForQuery(a, queryKey)
  )
  const primary = ranked[0]
  const noApostropheQuery = rawQuery.includes("'")
    ? rawQuery.replace(/'/g, '').replace(/\s+/g, ' ').trim()
    : undefined

  if (!primary) {
    return {
      candidates: noApostropheQuery ? [noApostropheQuery] : [],
      referenceTitles: [rawQuery]
    }
  }

  const romaji = cleanCandidateTitle(primary.title?.romaji)
  const english = cleanCandidateTitle(primary.title?.english)
  const country = primary.countryOfOrigin || undefined
  const romajiMatch = romaji ? computeTokenCoverage(rawQuery, romaji) : 0
  const englishMatch = english ? computeTokenCoverage(rawQuery, english) : 0

  const orderedRaw = []
  if (mediaType === 'MANGA' && (country === 'KR' || country === 'CN' || country === 'TW')) {
    // Katalog komik Indonesia umumnya pakai judul English untuk manhwa/manhua
    orderedRaw.push(
      noApostropheQuery,
      english,
      english ? extractConciseTitle(english) : undefined,
      romaji,
      romaji ? extractConciseTitle(romaji) : undefined
    )
  } else if (english && englishMatch >= romajiMatch) {
    orderedRaw.push(
      romaji,
      romaji ? extractConciseTitle(romaji) : undefined,
      noApostropheQuery,
      english,
      extractConciseTitle(english)
    )
  } else {
    orderedRaw.push(
      english,
      english ? extractConciseTitle(english) : undefined,
      noApostropheQuery,
      romaji,
      romaji ? extractConciseTitle(romaji) : undefined
    )
  }

  for (const syn of primary.synonyms || []) {
    const cleaned = cleanCandidateTitle(syn)
    if (cleaned && cleaned.length <= 60) orderedRaw.push(cleaned)
  }

  const secondary = ranked[1]
  if (secondary) {
    orderedRaw.push(
      cleanCandidateTitle(secondary.title?.romaji),
      cleanCandidateTitle(secondary.title?.english)
    )
  }

  const seenRaw = new Set([rawQuery.trim().toLowerCase()])
  const seenCompare = new Set()
  const candidates = []

  for (const cand of orderedRaw) {
    if (!cand) continue
    const rawKey = cand.trim().toLowerCase()
    const cmpKey = normalizeCompareKey(cand)
    if (!rawKey || !cmpKey || seenRaw.has(rawKey)) continue
    const isStrippedVariant =
      noApostropheQuery && rawKey === noApostropheQuery.toLowerCase()
    if (!isStrippedVariant) {
      if (cmpKey === queryKey || seenCompare.has(cmpKey)) continue
      seenCompare.add(cmpKey)
    }
    seenRaw.add(rawKey)
    candidates.push(cand)
    if (candidates.length >= 6) break
  }

  return {
    candidates,
    referenceTitles: [rawQuery, romaji, english].filter(Boolean)
  }
}

async function getMediaAliases(query, mediaType = 'ANIME') {
  const cleaned = normalizeSearchText(query)
  const key = normalizeCompareKey(cleaned)
  if (!key) return { candidates: [], referenceTitles: [query] }
  const cacheKey = `${mediaType}::${key}`
  const cached = aliasCache.get(cacheKey)
  if (cached && Date.now() - cached.createdAt < ALIAS_CACHE_TTL_MS) return cached.value

  let value
  try {
    const res = await fetch(ANILIST_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        query: ALIAS_QUERY,
        variables: { search: cleaned, type: mediaType }
      }),
      signal: AbortSignal.timeout(4500)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const json = await res.json()
    const mediaList = Array.isArray(json?.data?.Page?.media) ? json.data.Page.media : []
    value = buildAliasResolution(cleaned, mediaList, mediaType)
  } catch {
    value = { candidates: [], referenceTitles: [cleaned] }
  }

  if (aliasCache.size > 200) {
    const oldest = aliasCache.keys().next().value
    if (oldest) aliasCache.delete(oldest)
  }
  aliasCache.set(cacheKey, { value, createdAt: Date.now() })
  return value
}

/**
 * Jalankan satu source: query utama dulu, lalu fallback alias (maks 2)
 * hanya kalau hasil kuat belum cukup — sama seperti runBilingualMediaSearch di APK.
 */
async function runSourceWithAliases(fn, query, alias) {
  const refTitles = alias?.referenceTitles?.length ? alias.referenceTitles : [query]
  const first = await fn(query)
  const lists = [Array.isArray(first) ? first : []]
  let strong = countStrongMatches(lists[0], refTitles)

  if (strong < 2) {
    let attempts = 0
    for (const cand of alias?.candidates || []) {
      if (attempts >= 2) break
      attempts += 1
      try {
        const alt = await fn(cand)
        if (Array.isArray(alt) && alt.length) {
          lists.push(alt)
          strong += countStrongMatches(alt, refTitles)
          if (strong >= 2) break
        }
      } catch {
        // lanjut kandidat berikutnya
      }
    }
  }

  return mergeAndRankResults(lists, refTitles, (item) => item.link || item.title)
}

function dedupe(items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    const key = `${item.type}|${item.source}|${(item.link || item.meta?.id || item.meta?.userId || '').toLowerCase()}`
    const titleKey = `${item.type}|${item.source}|${cleanTitle(item.title).toLowerCase()}`
    if (seen.has(key) || seen.has(titleKey)) continue
    seen.add(key)
    seen.add(titleKey)
    out.push(item)
  }
  return out
}

/**
 * Cari konten di semua source (atau kategori/source tertentu).
 *
 * @param {object} opts
 * @param {string} opts.query
 * @param {'anime'|'film'|'comic'|'user'|'all'} [opts.category]
 * @param {string} [opts.source]
 */
export async function searchNaoflix({ query, category = 'all', source = null }) {
  const q = String(query || '').trim()
  if (!q) return { query: '', category, groups: [], items: [] }

  const cacheKey = `search|${category}|${source || '*'}|${q.toLowerCase()}`
  const cached = getCache(cacheKey)
  if (cached) return cached

  const types = category === 'all' ? ['anime', 'film', 'comic', 'user'] : [category]

  // Alias bilingual diambil sekali per jenis media (Anime & Komik)
  const [animeAlias, comicAlias] = await Promise.all([
    types.includes('anime') ? getMediaAliases(q, 'ANIME') : Promise.resolve(null),
    types.includes('comic') ? getMediaAliases(q, 'MANGA') : Promise.resolve(null)
  ])

  const tasks = []
  const meta = []

  for (const type of types) {
    const registry = SOURCES[type] || {}
    const alias = type === 'anime' ? animeAlias : type === 'comic' ? comicAlias : null
    const refTitles = alias?.referenceTitles?.length ? alias.referenceTitles : [q]
    for (const [sourceName, fn] of Object.entries(registry)) {
      if (source && source !== sourceName) continue
      tasks.push(() => runSourceWithAliases(fn, q, alias))
      meta.push({ type, source: sourceName, refTitles })
    }
  }

  const settled = await runPool(tasks, 3)
  const groups = settled.map((result, index) => {
    const { type, source: sourceName, refTitles } = meta[index]
    if (!result.ok) {
      return { type, source: sourceName, items: [], similar: [], error: result.error }
    }
    const rawItems = dedupe(Array.isArray(result.value) ? result.value : [])

    // Pencarian akun tidak pakai skor judul (Supabase sudah filter username/display_name)
    if (type === 'user') {
      return {
        type,
        source: sourceName,
        items: rawItems.slice(0, MAX_PER_SOURCE),
        similar: []
      }
    }

    const scored = rawItems.map((item) => ({
      item,
      score: scoreResultRelevance(item.title, refTitles)
    }))
    const strict = scored
      .filter((entry) => entry.score >= 1)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.item)
    const similar = scored
      .filter((entry) => entry.score > 0 && entry.score < 1)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.item)

    return {
      type,
      source: sourceName,
      items: strict.slice(0, MAX_PER_SOURCE),
      similar: similar.slice(0, 3)
    }
  })

  const flat = []
  for (const group of groups) {
    for (const item of group.items) {
      if (flat.length >= MAX_TOTAL) break
      flat.push(item)
    }
  }

  const approximate = flat.length === 0
  const payload = { query: q, category, source: source, groups, items: flat, approximate }
  setCache(cacheKey, payload)
  return payload
}

/* ------------------------------------------------------------------ */
/* Link builders (HTTPS saja — bot tidak kirim naoflix:// mentah)       */
/* ------------------------------------------------------------------ */

/**
 * Bangun URL https://naoflix.app/open?... dari satu item hasil search.
 * @param {object} item
 */
export function buildOpenUrl(item, { includeThumbnail = false } = {}) {
  if (!item || !item.type) return null
  const base = `${NAOFLIX_CONFIG.appDomain}/open`
  const params = new URLSearchParams()

  if (item.type === 'user') {
    const userId = item.meta?.userId
    if (!userId) return null
    params.set('type', 'user')
    params.set('userId', userId)
  } else if (item.type === 'film') {
    const id = item.meta?.id
    if (!id) return null
    params.set('type', 'film')
    params.set('source', item.source || 'lk21')
    params.set('id', id)
    params.set('title', item.title || '')
    // Poster film wajib: FilmDetail memakainya untuk cover sebelum detail ke-fetch
    if (item.thumbnail) params.set('poster', item.thumbnail)
    params.set('isTV', item.meta?.isTV ? '1' : '0')
    if (item.meta?.year) params.set('year', item.meta.year)
    if (item.meta?.rating) params.set('rating', item.meta.rating)
  } else {
    if (!item.link) return null
    params.set('type', item.type)
    params.set('source', item.source || '')
    params.set('link', item.link)
    params.set('title', item.title || '')
    if (includeThumbnail && item.thumbnail) params.set('thumbnail', item.thumbnail)
  }

  return `${base}?${params.toString()}`
}

/** URL share Nobar (halaman redirect) */
export function buildNobarUrl(roomId) {
  const room = String(roomId || '').replace(/[^A-Za-z0-9_-]/g, '')
  if (!room) return `${NAOFLIX_CONFIG.appDomain}/nobar`
  return `${NAOFLIX_CONFIG.appDomain}/nobar?room=${encodeURIComponent(room)}`
}

export default {
  SOURCES,
  CATEGORY_ALIASES,
  SOURCE_ALIASES,
  TYPE_LABELS,
  searchNaoflix,
  buildOpenUrl,
  buildNobarUrl,
  clearNaoflixCache
}
