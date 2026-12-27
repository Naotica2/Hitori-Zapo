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
    otakudesu: 'https://otakudesu.show',
    nimegami: 'https://nimegami.id',
    animelovers: 'https://api.animeverse.id/api/v1',
    lk21: 'https://gudangvape.com',
    lk21Referer: 'https://tv14.lk21official.cc/',
    lk21PosterBase: 'https://poster.assetsy.de/wp-content/uploads/',
    komiku: 'https://komiku.to',
    komikcast: 'https://komikcast.info',
    mynimeku: 'https://www.mynimeku.com',
    komikindo: 'https://komikindo.sh',
    bacakomik: 'https://bacakomik.cx'
  }
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
const DEFAULT_TIMEOUT = NAOFLIX_CONFIG.timeoutMs || 9000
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

/** LK21 lewat API pencarian gudangvape */
async function searchLk21(query) {
  const base = NAOFLIX_CONFIG.domains.lk21
  const posterBase = NAOFLIX_CONFIG.domains.lk21PosterBase
  const json = await fetchJson(
    `${base}/search.php?s=${encodeURIComponent(query)}&page=1`,
    { headers: { Referer: NAOFLIX_CONFIG.domains.lk21Referer } }
  )

  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.items) ? json.items : []
  return list
    .filter((item) => item?.title && (item.slug || item.id))
    .map((item) => {
      const poster = String(item.poster || '')
      const isTV = item.type === 'series' || item.season
      return {
        type: 'film',
        source: 'lk21',
        title: String(item.title).trim(),
        link: `https://naoflix.app/open?type=film&source=lk21&id=${encodeURIComponent(item.slug || item.id)}`,
        thumbnail: /^https?:\/\//i.test(poster) ? poster : poster ? `${posterBase}${poster.replace(/^\/+/, '')}` : '',
        meta: {
          id: String(item.slug || item.id),
          isTV,
          year: String(item.year || ''),
          rating: String(item.rating || ''),
          quality: String(item.quality || '')
        }
      }
    })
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

/** Komikcast — API /api/search */
async function searchKomikcast(query) {
  const base = NAOFLIX_CONFIG.domains.komikcast
  const json = await fetchJson(`${base}/api/search?q=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : []

  return list
    .filter((item) => item?.title && (item.slug || item.url))
    .map((item) => {
      const rawType = String(item.type || 'Manga').toLowerCase()
      const kind = rawType.includes('manhwa')
        ? 'Manhwa'
        : rawType.includes('manhua')
          ? 'Manhua'
          : 'Manga'
      const link = item.url
        ? absoluteUrl(base, item.url)
        : `${base}/manga/${item.slug}`
      return {
        type: 'comic',
        source: 'komikcast',
        title: cleanTitle(item.title),
        link,
        thumbnail: item.poster || '',
        meta: { kind, status: item.status || '' }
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
    const link = absoluteUrl(base, href)
    const title = cleanTitle($el.find('a.mynimeku-search-feed__series-title').text().trim())
    if (!title || !link) return
    if (!/\/(komik|series)\//.test(link)) return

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
  const html = await fetchText(`${base}/?s=${encodeURIComponent(query)}`, {
    headers: { Referer: `${base}/` }
  })
  const $ = cheerio.load(html)
  const items = []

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
    bacakomik: searchBacakomik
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
  komikcast: 'comic',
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
  bacakomik: { type: 'comic', source: 'bacakomik' }
}

export const TYPE_LABELS = {
  anime: 'Anime',
  film: 'Film',
  comic: 'Komik',
  user: 'Akun'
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
 * @returns {Promise<{ query: string, category: string, groups: Array<{type:string,source:string,items:Array,error?:string}>, items: Array }>}
 */
export async function searchNaoflix({ query, category = 'all', source = null }) {
  const q = String(query || '').trim()
  if (!q) return { query: '', category, groups: [], items: [] }

  const cacheKey = `search|${category}|${source || '*'}|${q.toLowerCase()}`
  const cached = getCache(cacheKey)
  if (cached) return cached

  const types = category === 'all' ? ['anime', 'film', 'comic', 'user'] : [category]
  const tasks = []
  const meta = []

  for (const type of types) {
    const registry = SOURCES[type] || {}
    for (const [sourceName, fn] of Object.entries(registry)) {
      if (source && source !== sourceName) continue
      tasks.push(() => fn(q))
      meta.push({ type, source: sourceName })
    }
  }

  const settled = await runPool(tasks, 3)
  const groups = settled.map((result, index) => {
    const { type, source: sourceName } = meta[index]
    if (!result.ok) {
      return { type, source: sourceName, items: [], error: result.error }
    }
    const items = dedupe(Array.isArray(result.value) ? result.value : [])
      .slice(0, MAX_PER_SOURCE)
    return { type, source: sourceName, items }
  })

  const flat = []
  for (const group of groups) {
    for (const item of group.items) {
      if (flat.length >= MAX_TOTAL) break
      flat.push(item)
    }
  }

  const payload = { query: q, category, source: source, groups, items: flat }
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
export function buildOpenUrl(item) {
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
    if (item.thumbnail) params.set('thumbnail', item.thumbnail)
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
