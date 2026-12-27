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
const MAX_ITEMS_PER_GROUP = 4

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
    '📖 Komik: Komiku, Komikcast, MyNimeku, Komikindo, Bacakomik\n' +
    '👤 Akun: NaoFlix\n\n' +
    `*Alias:* ${prefix}ns, ${prefix}nflix, ${prefix}nfl, ${prefix}nf`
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

function formatResults(result) {
  const footer =
    '\n━━━━━━━━━━━━━━━\n' +
    '📲 Klik link untuk membuka di aplikasi NaoFlix.\n' +
    '_Butuh aplikasi NaoFlix di Android → https://naoflix.app_'
  const budget = MAX_MESSAGE_LENGTH - footer.length
  const lines = []
  let shown = 0
  let length = 0

  const header =
    `${CATEGORY_ICON[result.category] || '🔎'} *NAOFLIX — ${result.query}*\n` +
    '━━━━━━━━━━━━━━━'
  lines.push(header)
  length += header.length

  for (const group of result.groups) {
    const items = (group.items || []).slice(0, MAX_ITEMS_PER_GROUP)
    if (!items.length) continue

    const groupHeader = `\n${CATEGORY_ICON[group.type] || '🔎'} *${(TYPE_LABELS[group.type] || group.type).toUpperCase()} — ${SOURCE_LABEL[group.source] || group.source}*`
    if (length + groupHeader.length > budget) break
    lines.push(groupHeader)
    length += groupHeader.length

    let index = 0
    for (const item of items) {
      index += 1
      const url = buildOpenUrl(item)
      if (!url) continue

      const meta = metaLine(item)
      const block =
        `${index}. *${item.title}*` +
        (meta ? `\n   _${meta}_` : '') +
        `\n   ${url}`

      if (length + block.length + 1 > budget) break
      lines.push(block)
      length += block.length + 1
      shown += 1
    }
  }

  const failed = result.groups.filter((g) => g.error)
  if (shown === 0) {
    const failedNames = failed.map((g) => SOURCE_LABEL[g.source] || g.source)
    return (
      `😕 *Tidak ada hasil untuk:* "${result.query}"\n\n` +
      'Coba:\n' +
      '• Periksa ejaan / pakai kata kunci yang lebih pendek\n' +
      '• Pilih kategori: *.naoflix anime|film|komik|akun <judul>*\n' +
      (failedNames.length ? `• Source yang gagal dihubungi: ${failedNames.join(', ')}\n` : '') +
      '• Atau ketik *.naoflix* untuk bantuan'
    )
  }

  lines.push(footer)
  return lines.join('\n')
}

export default {
  name: 'naoflix',
  aliases: ['ns', 'nflix', 'nfl', 'nf'],
  tags: 'tools',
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
