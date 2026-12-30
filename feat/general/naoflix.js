/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * naoflix.js — rilis terbaru NaoFlix dari cache Supabase (diisi naoflix-worker).
 *
 *   .animebaru   -> rilis anime terbaru
 *   .komikbaru   -> chapter komik terbaru
 *   .filmbaru    -> film / series terbaru
 *   .naoflixstatus -> status sumber (khusus staff/owner)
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

async function kirimTerbaru(ctx, kind) {
  const filter = kind === 'film' ? 'kind=in.(film,series)' : `kind=eq.${kind}`
  const rows = await sbSelect(
    `nf_releases?select=title,episode,kind,source,first_seen_at&${filter}&order=first_seen_at.desc&limit=8`
  )
  if (!rows?.length) {
    await ctx.reply('Belum ada data. Worker belum jalan atau cache kosong.')
    return
  }
  const label = LABEL[kind]
  const lines = rows.map((r, i) => {
    const ep = r.episode ? ` (${kind === 'anime' ? 'Ep' : 'Ch'} ${r.episode})` : ''
    return `${i + 1}. *${r.title}*${ep}\n   _${r.source} · ${relTime(r.first_seen_at)}_`
  })
  await ctx.reply(`${label.title}\n\n${lines.join('\n')}\n\n> _Sumber: cache naoflix-worker_`)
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

export default {
  name: 'naoflix',
  aliases: ['animebaru', 'komikbaru', 'filmbaru', 'naoflixstatus'],
  tags: 'general',
  description: 'Rilis terbaru NaoFlix: .animebaru .komikbaru .filmbaru .naoflixstatus',

  async run(ctx) {
    try {
      switch (ctx.command) {
        case 'animebaru':
          return await kirimTerbaru(ctx, 'anime')
        case 'komikbaru':
          return await kirimTerbaru(ctx, 'comic')
        case 'filmbaru':
          return await kirimTerbaru(ctx, 'film')
        case 'naoflixstatus':
          if (!ctx.isAdmin) return await ctx.reply('🚫 Khusus staff/owner bot.')
          return await statusSumber(ctx)
        default:
          return await ctx.reply(
            '📺 *NaoFlix*\n\n' +
              '• .animebaru — anime terbaru\n' +
              '• .komikbaru — chapter komik terbaru\n' +
              '• .filmbaru — film/series terbaru\n' +
              '• .on autonaoflix — (di grup) aktifkan broadcast rilis baru'
          )
      }
    } catch (err) {
      await ctx.reply(`⚠️ Gagal ambil data NaoFlix: ${err?.message ?? err}`)
    }
  }
}
