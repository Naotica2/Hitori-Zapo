/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * cardauction.js — Lelang kartu antar-pemain.
 *
 * .cardauction start <id> <harga> [durasi]  → mulai lelang (contoh 6h / 30m)
 * .cardauction bid <id> <jumlah>     → tawar (gold di-hold)
 * .cardauction mine / cancel <id>
 */
import {
  startAuction, placeBid, getActiveAuctions, cancelAuction
} from '../../core/gacha.js'
import { TIERS } from '../../src/gacha/rarity.js'

function fmtGold(n) {
  return Number(n ?? 0).toLocaleString('id-ID')
}

function fmtLeft(ms) {
  if (ms <= 0) return 'selesai'
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  return h ? `${h}j ${m}m` : `${m}m`
}

function parseDuration(raw) {
  const q = String(raw ?? '').toLowerCase()
  const m = q.match(/^(\d+)\s*(m|menit|h|jam|d|hari)?$/)
  if (!m) return 3_600_000
  const n = Number(m[1])
  const unit = m[2] ?? 'h'
  if (unit.startsWith('m')) return n * 60_000
  if (unit.startsWith('d')) return n * 86_400_000
  return n * 3_600_000
}

function auctionLine(row) {
  const tier = TIERS[row.tier ?? 'common'] ?? TIERS.common
  const variant = row.variant !== 'normal' ? ` •${row.variant}` : ''
  const bid = row.current_bid > 0 ? `bid ${fmtGold(row.current_bid)}G` : `start ${fmtGold(row.start_price)}G`
  return `│ \`#${row.id}\` ${tier.icon} *${row.card_id}*${variant} — ${bid} • ⏳ ${fmtLeft(row.ends_at - Date.now())}`
}

export default {
  name: 'cardauction',
  aliases: ['auction', 'lelang', 'ca'],
  tags: 'pokemon',
  cooldown: 3000,
  description: 'Lelang kartu antar-pemain (gold di-escrow saat bid)',

  async run(ctx) {
    const [sub = '', a = '', b = '', c = ''] = (ctx.text || '').trim().split(/\s+/)
    const cmd = sub.toLowerCase()

    if (cmd === 'start') {
      if (!a || !b) {
        return ctx.reply(`Format: ${ctx.prefix}cardauction start <card_id> <harga_awal> [durasi]\nContoh: ${ctx.prefix}cardauction start SV2a-018 1000 6h`)
      }
      const res = startAuction(ctx.sender, a, b, parseDuration(c))
      if (res.error === 'not_owned') return ctx.reply(`❌ Kamu tidak punya kartu \`${a}\`.`)
      if (res.error === 'locked') return ctx.reply('🔒 Kartu itu sedang dipakai transaksi lain.')
      if (res.error === 'too_many') return ctx.reply(`📦 Maksimal ${res.max} lelang aktif.`)
      if (res.error === 'bad_price') return ctx.reply('❌ Harga awal harus angka ≥ 1.')
      if (res.error === 'price_cap') return ctx.reply(`❌ Harga awal maksimal ${fmtGold(res.max)}G (5× nilai kartu).`)
      if (res.error) return ctx.reply(`❌ Gagal mulai lelang (${res.error}).`)

      return ctx.reply(
        `🔨 *LELANG DIBUKA*\n\n` +
        `│ 🆔 \`#${res.auctionId}\`\n` +
        `│ 🎴 ${a}\n` +
        `│ 💵 Harga awal: *${fmtGold(res.startPrice)}G*\n` +
        `│ ⏳ Berakhir: ${fmtLeft(res.endsAt - Date.now())}\n` +
        `│ 💡 Tawar: ${ctx.prefix}cardauction bid ${res.auctionId} <jumlah>`
      )
    }

    if (cmd === 'bid') {
      const id = Number(a)
      if (!Number.isInteger(id) || id < 1 || !b) {
        return ctx.reply(`Format: ${ctx.prefix}cardauction bid <auction_id> <jumlah>`)
      }
      const res = placeBid(ctx.sender, id, b)
      if (res.error === 'not_found') return ctx.reply(`❌ Lelang \`#${id}\` tidak ada.`)
      if (res.error === 'not_active') return ctx.reply(`❌ Lelang sudah ${res.status}.`)
      if (res.error === 'ended') return ctx.reply('⏳ Lelang ini sudah berakhir.')
      if (res.error === 'self_bid') return ctx.reply('❌ Tidak bisa menawar lelang sendiri.')
      if (res.error === 'too_low') return ctx.reply(`❌ Minimal tawaran *${fmtGold(res.min)}G*.`)
      if (res.error === 'insufficient_gold') {
        return ctx.reply(`😅 Gold tidak cukup. Butuh *${fmtGold(res.needed)}G*, punyamu *${fmtGold(res.have)}G*.`)
      }
      if (res.error) return ctx.reply(`❌ Gagal menawar (${res.error}).`)

      return ctx.reply(
        `✅ *TAWARAN MASUK*\n\n` +
        `│ 🆔 \`#${res.auctionId}\`\n` +
        `│ 💵 *${fmtGold(res.amount)}G* (di-hold)\n` +
        `│ 💰 Sisa: ${fmtGold(res.gold)}G\n` +
        (res.previousBidder ? '│ ℹ️ Penawar sebelumnya otomatis di-refund.\n' : '')
      )
    }

    if (cmd === 'cancel') {
      const id = Number(a)
      if (!Number.isInteger(id) || id < 1) return ctx.reply(`Format: ${ctx.prefix}cardauction cancel <auction_id>`)
      const res = cancelAuction(ctx.sender, id)
      if (res.error === 'not_found') return ctx.reply(`❌ Lelang \`#${id}\` tidak ada.`)
      if (res.error === 'not_owner') return ctx.reply('❌ Itu bukan lelangmu.')
      if (res.error === 'not_active') return ctx.reply(`❌ Lelang sudah ${res.status}.`)
      if (res.error === 'has_bid') return ctx.reply('❌ Sudah ada penawar, lelang tidak bisa dibatalkan.')
      return ctx.reply(`🗑️ Lelang \`#${id}\` dibatalkan. Kartu kembali ke koleksimu.`)
    }

    if (cmd === 'mine') {
      const mine = getActiveAuctions(50).filter((r) => r.seller === ctx.sender)
      if (!mine.length) {
        return ctx.reply(`📭 Kamu tidak punya lelang aktif.\nMulai: ${ctx.prefix}cardauction start <card_id> <harga>`)
      }
      return ctx.reply(
        `╭─🔨「 *LELANG-MU* 」🔨─╮\n│\n` +
        `${mine.map(auctionLine).join('\n')}\n│\n` +
        `│ 💡 Batalkan: ${ctx.prefix}cardauction cancel <id>\n` +
        `╰────────────────────✦╯`
      )
    }

    const rows = getActiveAuctions(10)
    if (!rows.length) {
      return ctx.reply(
        `╭─🔨「 *LELANG KARTU* 」🔨─╮\n│\n` +
        `│ 📭 Belum ada lelang aktif.\n│\n` +
        `│ 💡 Mulai: ${ctx.prefix}cardauction start <card_id> <harga> [durasi]\n` +
        `│ 💡 Tawar: ${ctx.prefix}cardauction bid <id> <jumlah>\n` +
        `╰────────────────────✦╯`
      )
    }

    return ctx.reply(
      `╭─🔨「 *LELANG KARTU* 」🔨─╮\n│\n` +
      `${rows.map(auctionLine).join('\n')}\n│\n` +
      `│ 💡 Tawar: ${ctx.prefix}cardauction bid <id> <jumlah>\n` +
      `╰────────────────────✦╯`
    )
  }
}