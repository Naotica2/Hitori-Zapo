/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * naoflix.js — rilis terbaru NaoFlix dari cache Supabase (diisi naoflix-worker).
 *
 *   .animebaru [source]   -> rilis anime terbaru (mis. .animebaru nimegami)
 *   .komikbaru [source]   -> chapter komik terbaru (mis. .komikbaru shinigami)
 *   .filmbaru             -> film / series terbaru
 *   .naoflixstatus        -> status sumber (khusus staff/owner)
 *
 * Baca pakai SUPABASE_ANON_KEY (tabel nf_releases boleh dibaca publik lewat RLS).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const BOT_ROOT = fileURLToPath(new URL('../..', import.meta.url))

function readDotEnv() {
  const out = {}
  try {
    const raw = readFileSync(join(BOT_ROOT, '.env'), 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const i = t.indexOf('=')
      if (i <= 0) continue
      out[t.slice(0, i).trim()] = t.slice(i + 1).trim()
    }
  } catch {}
  return out
}

const ENV = { ...readDotEnv(), ...process.env }
const SB_URL = ENV.SUPABASE_URL || ''
const SB_ANON = ENV.SUPABASE_ANON_KEY || ''

async function sbSelect(path) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    headers: { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}` }
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

function relTime(iso) {
  if (!iso) return ''
  const diff = Date.now() - new Date(iso).getTime()
  const m = Math.floor(diff / 60000)
  if (m < 1) return 'baru saja'
  if (m < 60) return `${m} mnt lalu`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} jam lalu`
  return `${Math.floor(h / 24)} hari lalu`
}

const LABEL = {
  anime: { title: '🎬 *ANIME TERBARU*', unit: 'Ep' },
  comic: { title: '📚 *KOMIK TERBARU*', unit: 'Ch' },
  film: { title: '🎞️ *FILM/SERIES TERBARU*', unit: '' }
}

const SOURCES = {
  anime: ['otakudesu', 'nimegami', 'animelovers'],
  comic: ['komiku', 'mynimeku', 'bacakomik', 'shinigami', 'komikindo', 'luvyaa', 'komikcast', 'cgbum'],
  film: ['lk21']
}

function sourceArg(kind, text) {
  const arg = String(text || '').trim().toLowerCase().split(/\s+/)[0] || ''
  if (!arg) return { source: null, invalid: null }
  if (SOURCES[kind].includes(arg)) return { source: arg, invalid: null }
  const alias = { al: 'animelovers', animeindo: 'otakudesu', otakudesu: 'otakudesu' }[arg]
  if (alias && SOURCES[kind].includes(alias)) return { source: alias, invalid: null }
  return { source: null, invalid: arg }
}

/** Ringkasan semua rilis baru (anime+komik+film) + sumber yang update. */
async function updateSemua(ctx) {
  const chunks = await Promise.all([
    sbSelect('nf_releases?select=title,episode,kind,source,first_seen_at&kind=eq.anime&order=first_seen_at.desc&limit=5'),
    sbSelect('nf_releases?select=title,episode,kind,source,first_seen_at&kind=eq.comic&order=first_seen_at.desc&limit=5'),
    sbSelect('nf_releases?select=title,episode,kind,source,first_seen_at&kind=in.(film,series)&order=first_seen_at.desc&limit=5'),
  ])
  const [anime, comic, film] = chunks
  const sections = []
  const push = (title, rows, unit) => {
    if (!rows?.length) return
    const lines = rows.map((r, i) => {
      // satuan per item: komik = Ch, selain itu (anime/film/series) = Ep
      const short = r.kind === 'comic' ? 'Ch' : 'Ep'
      const ep = r.episode ? ` (${short} ${r.episode})` : ''
      return `${i + 1}. *${r.title}*${ep}\n   _${r.source} · ${relTime(r.first_seen_at)}_`
    })
    const srcs = [...new Set(rows.map((r) => r.source))]
    sections.push(`${title}\n${lines.join('\n')}\n_Update dari: ${srcs.join(', ')}_`)
  }
  push('🎬 *ANIME*', anime, 'Ep')
  push('📚 *KOMIK*', comic, 'Ch')
  push('🎞️ *FILM/SERIES*', film, 'Ep')
  if (!sections.length) {
    return ctx.reply('Belum ada data rilis. Worker belum jalan atau cache kosong.')
  }
  await ctx.reply(
    `🆕 *UPDATE NAOFLIX* 🆕\n\n${sections.join('\n\n')}\n\n> _data naoflix-worker · ${relTime(new Date().toISOString())}_`
  )
}

async function kirimTerbaru(ctx, kind) {
  const { source, invalid } = sourceArg(kind, ctx.text)
  if (invalid) {
    return ctx.reply(
      `❌ Sumber *${invalid}* tidak dikenal untuk ${kind}.\n` +
        `Pilih: ${SOURCES[kind].map((s) => `*${s}*`).join(', ')}\n\n` +
        `Contoh: *.${kind}baru ${SOURCES[kind][0]}*`
    )
  }

  const kindFilter = kind === 'film' ? 'kind=in.(film,series)' : `kind=eq.${kind}`
  const srcFilter = source ? `&source=eq.${source}` : ''
  const rows = await sbSelect(
    `nf_releases?select=title,episode,kind,source,first_seen_at&${kindFilter}${srcFilter}&order=first_seen_at.desc&limit=10`
  )
  if (!rows?.length) {
    await ctx.reply(
      source
        ? `Belum ada rilis baru dari *${source}*. Coba sumber lain atau tanpa nama sumber.`
        : 'Belum ada data. Worker belum jalan atau cache kosong.'
    )
    return
  }

  const label = LABEL[kind]
  const lines = rows.map((r, i) => {
    const ep = r.episode ? ` (${kind === 'anime' || r.kind === 'series' ? 'Ep' : 'Ch'} ${r.episode})` : ''
    return `${i + 1}. *${r.title}*${ep}\n   _${r.source} · ${relTime(r.first_seen_at)}_`
  })
  const footer = source
    ? `\n\n> _Sumber: ${source} · data naoflix-worker_`
    : `\n\n> _Sumber: cache naoflix-worker · filter: .${kind}baru <source>_`
  await ctx.reply(`${label.title}\n\n${lines.join('\n')}${footer}`)
}

async function statusSumber(ctx) {
  const rows = await sbSelect('nf_source_scores?select=source,success_rate_24h,avg_ms_24h,last_ok_at&order=success_rate_24h.asc')
  if (!rows?.length) {
    await ctx.reply('Belum ada data health.')
    return
  }
  const lines = rows.map((r) => {
    const icon = r.success_rate_24h >= 90 ? '🟢' : r.success_rate_24h > 0 ? '🟡' : '🔴'
    return `${icon} *${r.source}* — ${r.success_rate_24h}% · ${r.avg_ms_24h ?? '-'}ms`
  })
  await ctx.reply(`🩺 *STATUS SUMBER NAOFLIX* (24 jam)\n\n${lines.join('\n')}`)
}

const CMD_KIND = {
  animebaru: 'anime',
  anbar: 'anime',
  animeupdate: 'anime',
  komikbaru: 'comic',
  kombar: 'comic',
  komikupdate: 'comic',
  filmbaru: 'film',
  filmbar: 'film',
  filmupdate: 'film'
}

export default {
  name: 'animebaru',
  aliases: [
    'anbar',
    'animeupdate',
    'komikbaru',
    'kombar',
    'komikupdate',
    'filmbaru',
    'filmbar',
    'filmupdate',
    'naoflixstatus',
    'nfstatus',
    'naoflixupdate',
    'nfupdate'
  ],
  tags: 'naoflix',
  description: 'Rilis terbaru NaoFlix: .animebaru .komikbaru .filmbaru [sumber] · .naoflixstatus',

  async run(ctx) {
    try {
      const cmd = String(ctx.command || '').toLowerCase()
      const kind = CMD_KIND[cmd]
      if (kind) return await kirimTerbaru(ctx, kind)
      if (cmd === 'naoflixupdate' || cmd === 'nfupdate') return await updateSemua(ctx)
      if (cmd === 'naoflixstatus' || cmd === 'nfstatus') {
        if (!ctx.isAdmin) return await ctx.reply('🚫 Khusus staff/owner bot.')
        return await statusSumber(ctx)
      }
      return await ctx.reply(
        '📺 *NaoFlix — Rilis Baru*\n\n' +
          '• .animebaru [sumber] — anime terbaru\n' +
          '• .komikbaru [sumber] — chapter komik terbaru\n' +
          '• .filmbaru — film/series terbaru\n' +
          '• .naoflixstatus — status sumber (staff)\n\n' +
          '*Filter sumber:*\n' +
          `📺 ${SOURCES.anime.join(', ')}\n` +
          `📚 ${SOURCES.comic.join(', ')}\n` +
          `🎞️ ${SOURCES.film.join(', ')}\n\n` +
          'Contoh: .animebaru nimegami · .komikbaru shinigami\n' +
          'Cari judul: .naoflix <judul> (alias .ns)'
      )
    } catch (err) {
      await ctx.reply(`⚠️ Gagal ambil data NaoFlix: ${err?.message ?? err}`)
    }
  }
}
