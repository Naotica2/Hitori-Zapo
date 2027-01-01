/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * naoflix.js — Cari Anime, Film, Komik & Akun lalu buka di aplikasi NaoFlix
 *
 * Alur: user → bot (.naoflix / .ns) → scraper multi-source → link https://naoflix.app/open
 *       → halaman redirect → APK NaoFlix (deep link) buka Detail / FromUrl.
 */
import config from '../../config.js'
import { logger } from '../../core/logger.js'
import {
  CATEGORY_ALIASES,
  SOURCE_ALIASES,
  TYPE_LABELS,
  searchNaoflix,
  buildOpenUrl
} from '../../scraper/NAOFLIX.js'

const MAX_MESSAGE_LENGTH = 3900
const MAX_ITEMS_PER_GROUP = 2

const CATEGORY_ICON = {
  anime: '📺',
  film: '🎬',
  comic: '📖',
  user: '👤'
}

const SOURCE_LABEL = {
  otakudesu: 'Otakudesu',
  nimegami: 'Nimegami',
  animelovers: 'Animelovers',
  lk21: 'LK21',
  komiku: 'Komiku',
  komikcast: 'Komikcast',
  mynimeku: 'MyNimeku',
  komikindo: 'Komikindo',
  bacakomik: 'Bacakomik',
  shinigami: 'Shinigami',
  luvyaa: 'Luvyaa',
  cgbum: 'CGBUM',
  naoflix: 'NaoFlix'
}

function parseQuery(raw) {
  const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean)
  let category = 'all'
  let source = null
  let sourceType = null

  if (tokens.length) {
    const cat = CATEGORY_ALIASES[tokens[0].toLowerCase()]
    if (cat) {
      category = cat
      tokens.shift()
    }
  }

  if (tokens.length) {
    const src = SOURCE_ALIASES[tokens[0].toLowerCase()]
    if (src) {
      source = src.source
      sourceType = src.type
      tokens.shift()
      if (category === 'all') category = sourceType
    }
  }

  return { category, source, query: tokens.join(' ').trim() }
}

function helpText(prefix) {
  return (
    '🍿 *NAOFLIX SEARCH*\n' +
    'Cari Anime, Film, Komik, dan Akun lalu buka langsung di aplikasi NaoFlix.\n\n' +
    '*Format:*\n' +
    `• *${prefix}naoflix <judul>* — cari di semua kategori\n` +
    `• *${prefix}naoflix anime <judul>*\n` +
    `• *${prefix}naoflix film <judul>*\n` +
    `• *${prefix}naoflix komik <judul>*\n` +
    `• *${prefix}naoflix akun <username>*\n\n` +
    '*Pilih source (opsional):*\n' +
    `• *${prefix}naoflix anime nimegami one piece*\n` +
    `• *${prefix}naoflix komik komikcast solo leveling*\n` +
    `• *${prefix}naoflix film lk21 avengers*\n\n` +
    '*Source tersedia:*\n' +
    '📺 Anime: Otakudesu, Nimegami, Animelovers\n' +
    '🎬 Film: LK21\n' +
    '📖 Komik: Komiku, Komikcast, MyNimeku, Komikindo, Bacakomik, Shinigami, Luvyaa, CGBUM\n' +
    '👤 Akun: NaoFlix\n\n' +
    `*Alias search:* ${prefix}ns, ${prefix}nflix, ${prefix}nfl, ${prefix}nf\n\n` +
    '*Feed rilis (dari worker):*\n' +
    `• *${prefix}animebaru* [sumber] · *${prefix}komikbaru* [sumber] · *${prefix}filmbaru* [sumber]\n` +
    `• *${prefix}naoflixupdate* (${prefix}nfupdate) — ringkasan anime + komik + film + sumber yang update\n` +
    `• *${prefix}naoflixstatus* (${prefix}nfstatus) — kesehatan sumber (staff)\n\n` +
    `*Grup WA:* admin aktifkan digest rilis dengan *${prefix}on autonaoflix*`
  )
}

function metaLine(item) {
  const parts = []
  if (item.meta?.kind) parts.push(item.meta.kind)
  if (item.meta?.status) parts.push(item.meta.status)
  if (item.meta?.chapter) parts.push(item.meta.chapter)
  if (item.meta?.year) parts.push(item.meta.year)
  if (item.meta?.rating) parts.push(`⭐ ${item.meta.rating}`)
  if (item.meta?.username && item.type === 'user') parts.push(`@${item.meta.username}`)
  return parts.filter(Boolean).join(' • ')
}

const FOOTER =
  '\n━━━━━━━━━━━━━━\n' +
  '📲 Klik link untuk buka di aplikasi NaoFlix.\n' +
  '_Belum punya aplikasi? https://naoflix.app_'

function itemBlock(item, index, withSource) {
  const url = buildOpenUrl(item)
  if (!url) return ''
  const metaParts = [metaLine(item)]
  if (withSource) metaParts.push(SOURCE_LABEL[item.source] || item.source)
  const meta = metaParts.filter(Boolean).join(' • ')
  return `${index}. *${item.title}*` + (meta ? `\n_${meta}_` : '') + `\n${url}`
}

function formatSuggestion(result) {
  const pool = []
  for (const group of result.groups) {
    for (const item of group.similar || []) {
      pool.push(item)
    }
  }
  const picks = pool.slice(0, 5)

  if (!picks.length) {
    const failed = result.groups.filter((g) => g.error)
    const failedNames = failed.map((g) => SOURCE_LABEL[g.source] || g.source)
    return (
      `😕 *Tidak ada hasil untuk:* _${result.query}_\n\n` +
      'Coba:\n' +
      '• Periksa ejaan atau pakai kata kunci lebih pendek\n' +
      '• Pilih kategori: *.naoflix anime|film|komik|akun <judul>*\n' +
      (failedNames.length ? `• Source gagal dihubungi: ${failedNames.join(', ')}\n` : '') +
      '• Ketik *.naoflix* untuk bantuan'
    )
  }

  const lines = [
    `😕 *Tidak ada yang persis cocok untuk:* _${result.query}_`,
    '',
    '*Mungkin maksud kamu:*'
  ]
  picks.forEach((item, i) => {
    const block = itemBlock(item, i + 1, true)
    if (block) lines.push(block)
  })
  lines.push('', '_Perjelas kata kunci atau pilih kategori/source._')
  return lines.join('\n')
}

function formatResults(result) {
  if (!result.items.length) return formatSuggestion(result)

  const budget = MAX_MESSAGE_LENGTH - FOOTER.length
  const lines = []
  let length = 0

  const header = `🍿 *NAOFLIX* — _${result.query}_\n━━━━━━━━━━━━━━`
  lines.push(header)
  length += header.length

  const seen = new Set()

  for (const group of result.groups) {
    const items = (group.items || []).slice(0, MAX_ITEMS_PER_GROUP)
    if (!items.length) continue

    const groupHeader = `\n${CATEGORY_ICON[group.type] || '🔎'} *${(TYPE_LABELS[group.type] || group.type).toUpperCase()}* — _${SOURCE_LABEL[group.source] || group.source}_`
    if (length + groupHeader.length > budget) break
    lines.push(groupHeader)
    length += groupHeader.length

    let index = 0
    for (const item of items) {
      const key = `${item.source}|${String(item.title).toLowerCase()}`
      if (seen.has(key)) continue
      index += 1
      const block = itemBlock(item, index, false)
      if (!block) continue

      const chunk = `\n${block}`
      if (length + chunk.length > budget) break
      lines.push(chunk)
      length += chunk.length
      seen.add(key)
    }
  }

  lines.push(FOOTER)
  return lines.join('\n')
}

export default {
  name: 'naoflix',
  aliases: ['ns', 'nflix', 'nfl', 'nf'],
  tags: 'naoflix',
  cooldown: 4000,
  description: 'Cari Anime, Film, Komik & Akun lalu buka di aplikasi NaoFlix',

  async run(ctx) {
    const prefix = config.mainPrefix
    const raw = String(ctx.text || '').trim()

    if (!raw || /^(help|bantuan|-h|--help)$/i.test(raw)) {
      return ctx.reply(helpText(prefix))
    }

    const parsed = parseQuery(raw)
    if (!parsed.query) {
      return ctx.reply(
        `Kata kuncinya mana, Kak? Contoh: *${prefix}naoflix ${
          parsed.category === 'user' ? 'akun naonao' : parsed.category === 'film' ? 'film avengers' : 'one piece'
        }*\n\nKetik *${prefix}naoflix* untuk bantuan lengkap.`
      )
    }

    await ctx.react('⏳')

    try {
      const result = await searchNaoflix({
        query: parsed.query,
        category: parsed.category,
        source: parsed.source
      })

      if (!result.items.length) {
        const failed = result.groups.filter((g) => g.error)
        if (failed.length === result.groups.length && failed.length > 0) {
          await ctx.react('❎')
          return ctx.reply(
            '⚠️ Semua source sedang tidak bisa dihubungi.\n' +
              failed.map((g) => `• ${SOURCE_LABEL[g.source] || g.source}: ${g.error}`).join('\n') +
              '\n\nCoba lagi beberapa saat lagi ya.'
          )
        }
        await ctx.react('❎')
        return ctx.reply(formatResults(result))
      }

      const message = formatResults(result)
      await ctx.react('✅')
      return ctx.reply(message)
    } catch (error) {
      logger.error(`[naoflix] ${error?.message || error}`)
      await ctx.react('❎')
      return ctx.reply('😵 Terjadi kesalahan saat mencari di NaoFlix. Coba lagi sebentar lagi ya.')
    }
  }
}
