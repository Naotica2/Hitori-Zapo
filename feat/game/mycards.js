/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * mycards.js — Koleksi kartu gacha.
 *
 * .mycards                  → daftar kartu
 * .mycards binder           → carousel 8 kartu termahal
 * .mycards sell <id> [n]    → jual ke NPC (60% nilai)
 * .mycards dust <id> [n]    → tukar duplikat jadi dust
 */
import { getBalance } from '../../core/database.js'
import {
  getCollection, sellToNpc, dustCard, getDust, findCard
} from '../../core/gacha.js'
import { TIERS, npcPrice, VARIANT_MULT } from '../../src/gacha/rarity.js'
import { downloadCardImage, getCardDetail } from '../../scraper/TCGDEX.js'

const PAGE_SIZE = 15

function fmtGold(n) {
  return Number(n ?? 0).toLocaleString('id-ID')
}

function valueOf(row) {
  return Math.round((TIERS[row.tier ?? 'common']?.value ?? 50) * (VARIANT_MULT[row.variant] ?? 1))
}

function parseIdAmount(list) {
  const arr = [...list]
  let amount = 1
  if (arr.length > 1 && /^\d+$/.test(arr[arr.length - 1])) {
    amount = Math.max(1, Number(arr.pop()))
  }
  return { cardId: arr.join(' '), amount }
}

export default {
  name: 'mycards',
  aliases: ['koleksi', 'mycard', 'cards', 'deck'],
  tags: 'pokemon',
  cooldown: 3000,
  description: 'Koleksi kartu gacha: lihat, jual ke NPC, atau jadi dust',
  async run(ctx) {
    const [sub = '', ...rest] = (ctx.text || '').trim().split(/\s+/)
    const cmd = sub.toLowerCase()

    if (cmd === 'sell') {
      const { cardId, amount } = parseIdAmount(rest)
      if (!cardId) return ctx.reply(`Format: ${ctx.prefix}mycards sell <card_id> [jumlah]`)

      const res = sellToNpc(ctx.sender, cardId, amount)
      if (res.error === 'not_owned') return ctx.reply(`❌ Kamu tidak punya kartu \`${cardId}\`.`)
      if (res.error === 'locked') return ctx.reply('🔒 Kartu itu sedang dijual di market. Batalkan listing dulu.')
      if (res.error === 'insufficient') return ctx.reply(`😅 Kamu cuma punya ${res.have} kartu itu.`)

      return ctx.reply(
        `💰 *JUAL KE NPC*\n\n` +
        `│ 🎴 ${res.cardId} ×${res.amount}\n` +
        `│ 💵 ${fmtGold(res.price)}G/pcs → *${fmtGold(res.total)}G*\n` +
        `│ 💰 Dompet: ${fmtGold(res.gold)}G`
      )
    }

    if (cmd === 'dust') {
      const { cardId, amount } = parseIdAmount(rest)
      if (!cardId) return ctx.reply(`Format: ${ctx.prefix}mycards dust <card_id> [jumlah]`)

      const res = dustCard(ctx.sender, cardId, amount)
      if (res.error === 'not_owned') return ctx.reply(`❌ Kamu tidak punya kartu \`${cardId}\`.`)
      if (res.error === 'locked') return ctx.reply('🔒 Kartu itu sedang dijual di market.')
      if (res.error === 'insufficient') return ctx.reply(`😅 Kamu cuma punya ${res.have} kartu itu.`)
      if (res.error === 'limit') return ctx.reply(`Maksimal ${res.max} kartu per perintah dust.`)

      return ctx.reply(
        `✨ *JADI DUST*\n\n` +
        `│ 🎴 ${res.cardId} ×${res.amount}\n` +
        `│ ✨ +${fmtGold(res.gained)} dust\n` +
        `│ ✨ Total dust: ${fmtGold(res.dust)}`
      )
    }

    const collection = getCollection(ctx.sender)
    if (!collection.length) {
      return ctx.reply(
        `🃏 Koleksimu masih kosong.\n\n` +
        `Buka pack dulu: ${ctx.prefix}gacha open starter`
      )
    }

    collection.sort((a, b) => valueOf(b) - valueOf(a))

    if (cmd === 'binder') {
      const top = collection.slice(0, 5)
      const sent = []
      for (const row of top) {
        const tier = TIERS[row.tier ?? 'common'] ?? TIERS.common
        const caption =
          `${tier.icon} *${row.card_id}*${row.variant !== 'normal' ? ` • ${row.variant}` : ''}\n` +
          `×${row.amount} • ${fmtGold(valueOf(row))}G • ${tier.label}`
        try {
          const detail = await getCardDetail(row.card_id)
          if (!detail?.image) continue
          const img = await downloadCardImage({ id: row.card_id, image: detail.image })
          if (!img) continue
          await ctx.client.message.send(ctx.chat, {
            type: 'image', media: img.buffer, mimetype: img.mimetype, caption
          })
          sent.push(row.card_id)
        } catch { /* kartu tanpa gambar → lewati */ }
      }
      if (!sent.length) return ctx.reply('❌ Gambar kartu tidak tersedia untuk binder saat ini.')
      return
    }

    const page = Math.max(1, Number(sub) || 1)
    const start = (page - 1) * PAGE_SIZE
    const slice = collection.slice(start, start + PAGE_SIZE)
    const totalPages = Math.ceil(collection.length / PAGE_SIZE)
    const bal = getBalance(ctx.sender)

    const lines = slice.map((row) => {
      const tier = TIERS[row.tier ?? 'common'] ?? TIERS.common
      const lock = row.locked ? ' 🔒' : ''
      const variant = row.variant !== 'normal' ? ` •${row.variant}` : ''
      return `│ ${tier.icon} *${row.card_id}*${variant} ×${row.amount}${lock} — ${fmtGold(valueOf(row))}G`
    })

    const totalValue = collection.reduce((sum, row) => sum + valueOf(row) * row.amount, 0)

    return ctx.reply(
      `╭─🃏「 *KOLEKSI KARTU* 」🃏─╮\n` +
      `│\n` +
      `│ 🗂️ ${collection.length} jenis • 💵 ${fmtGold(totalValue)}G\n` +
      `│ ✨ Dust: ${fmtGold(getDust(ctx.sender))} • 💰 ${fmtGold(bal.gold)}G\n` +
      `│\n` +
      `${lines.join('\n')}\n` +
      (totalPages > 1 ? `│\n│ 📄 Halaman ${page}/${totalPages}\n` : '') +
      `│\n` +
      `│ 💡 Jual: ${ctx.prefix}mycards sell <id>\n` +
      `│ ✨ Dust: ${ctx.prefix}mycards dust <id>\n` +
      `│ 🃏 Binder: ${ctx.prefix}mycards binder\n` +
      `╰────────────────────✦╯`
    )
  }
}
