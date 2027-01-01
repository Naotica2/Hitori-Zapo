/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * cardmarket.js — Pasar kartu antar-pemain (fixed price, fee 5%).
 *
 * .cardmarket                       → listing terbaru
 * .cardmarket list <id> <harga>     → pasang kartu
 * .cardmarket buy <listing_id>      → beli kartu
 * .cardmarket cancel <listing_id>   → tarik listing
 * .cardmarket mine                  → listing milikmu
 * .cardmarket search <card_id>      → cari listing kartu tertentu
 */
import {
  listCard, buyListing, cancelListing, getListings, getMyListings, findCard
} from '../../core/gacha.js'
import { TIERS, VARIANT_MULT } from '../../src/gacha/rarity.js'

function fmtGold(n) {
  return Number(n ?? 0).toLocaleString('id-ID')
}

function valueOf(row) {
  return Math.round((TIERS[row.tier ?? 'common']?.value ?? 50) * (VARIANT_MULT[row.variant] ?? 1))
}

function listingLine(row) {
  const tier = TIERS[row.tier ?? 'common'] ?? TIERS.common
  const variant = row.variant !== 'normal' ? ` •${row.variant}` : ''
  return `│ \`#${row.id}\` ${tier.icon} *${row.card_id}*${variant} — *${fmtGold(row.price)}G*`
}

const HELP =
  '╭─🏪「 *MARKET KARTU* 」🏪─╮\n' +
  '│\n' +
  '│ 💡 *Jual ke player:*\n' +
  '│ .cardmarket list <card_id> <harga>\n' +
  '│ 💡 *Beli:*\n' +
  '│ .cardmarket buy <listing_id>\n' +
  '│ 💡 *Tarik jualan:*\n' +
  '│ .cardmarket cancel <listing_id>\n' +
  '│ 💡 *Listing milikmu:* .cardmarket mine\n' +
  '│ 💡 *Cari kartu:* .cardmarket search <card_id>\n' +
  '│\n' +
  '│ ℹ️ Fee penjual 5% • maks 5 listing\n' +
  '│ ℹ️ Harga maks 5× nilai kartu\n' +
  '╰────────────────────✦╯'

export default {
  name: 'cardmarket',
  aliases: ['cardm', 'pasarkartu', 'cm'],
  tags: 'pokemon',
  cooldown: 3000,
  description: 'Market kartu antar-pemain: jual, beli, tarik listing',
  async run(ctx) {
    const [sub = '', a = '', b = ''] = (ctx.text || '').trim().split(/\s+/)
    const cmd = sub.toLowerCase()

    if (cmd === 'list') {
      if (!a) return ctx.reply(HELP)
      const row = findCard(ctx.sender, a)
      if (!row) return ctx.reply(`❌ Kamu tidak punya kartu \`${a}\`.`)

      const res = listCard(ctx.sender, a, b)
      if (res.error === 'locked') return ctx.reply('🔒 Kartu itu sudah dijual di market.')
      if (res.error === 'too_many') return ctx.reply(`📦 Maksimal ${res.max} listing aktif.`)
      if (res.error === 'bad_price') return ctx.reply('❌ Harga harus angka ≥ 1.')
      if (res.error === 'price_cap') {
        return ctx.reply(`❌ Harga maksimal *${fmtGold(res.max)}G* (5× nilai ${fmtGold(res.value)}G).`)
      }
      if (res.error) return ctx.reply(`❌ Gagal pasang listing (${res.error}).`)

      return ctx.reply(
        `🏪 *LISTING TERPASANG*\n\n` +
        `│ 🆔 \`#${res.listingId}\`\n` +
        `│ 🎴 ${a} ×${row.amount}\n` +
        `│ 💵 *${fmtGold(res.price)}G*\n` +
        `│ ℹ️ Fee penjual 5% = ${fmtGold(Math.floor(res.price * 0.05))}G\n` +
        `│ 💡 Tarik: ${ctx.prefix}cardmarket cancel ${res.listingId}`
      )
    }

    if (cmd === 'buy') {
      const id = Number(a)
      if (!Number.isInteger(id) || id < 1) return ctx.reply(`Format: ${ctx.prefix}cardmarket buy <listing_id>`)

      const res = await buyListing(ctx.sender, id)
      if (res.error === 'not_found') return ctx.reply(`❌ Listing \`#${id}\` tidak ada.`)
      if (res.error === 'not_active') return ctx.reply(`❌ Listing \`#${id}\` sudah ${res.status}.`)
      if (res.error === 'self_buy') return ctx.reply('❌ Tidak bisa beli listing milik sendiri.')
      if (res.error === 'insufficient_gold') {
        return ctx.reply(`😅 Gold tidak cukup. Butuh *${fmtGold(res.needed)}G*, punyamu *${fmtGold(res.have)}G*.`)
      }
      if (res.error) return ctx.reply(`❌ Gagal beli (${res.error}).`)

      return ctx.reply(
        `✅ *PEMBELIAN BERHASIL*\n\n` +
        `│ 🎴 ${res.cardId} (${res.variant})\n` +
        `│ 💵 ${fmtGold(res.price)}G\n` +
        `│ 💰 Sisa: ${fmtGold(res.gold)}G\n` +
        `│ ℹ️ Fee market: ${fmtGold(res.fee)}G (dibakar)`
      )
    }

    if (cmd === 'cancel') {
      const id = Number(a)
      if (!Number.isInteger(id) || id < 1) return ctx.reply(`Format: ${ctx.prefix}cardmarket cancel <listing_id>`)

      const res = cancelListing(ctx.sender, id)
      if (res.error === 'not_found') return ctx.reply(`❌ Listing \`#${id}\` tidak ada.`)
      if (res.error === 'not_owner') return ctx.reply('❌ Itu bukan listing milikmu.')
      if (res.error === 'not_active') return ctx.reply(`❌ Listing sudah ${res.status}.`)

      return ctx.reply(`🗑️ Listing \`#${id}\` ditarik. Kartu kembali ke koleksimu.`)
    }

    if (cmd === 'mine') {
      const rows = getMyListings(ctx.sender)
      if (!rows.length) return ctx.reply(`📭 Belum ada listing aktif.\nPasang: ${ctx.prefix}cardmarket list <card_id> <harga>`)
      return ctx.reply(
        `╭─📦「 *LISTING-MU* 」📦─╮\n│\n` +
        `${rows.map(listingLine).join('\n')}\n│\n` +
        `│ 💡 Tarik: ${ctx.prefix}cardmarket cancel <id>\n` +
        `╰────────────────────✦╯`
      )
    }

    if (cmd === 'search') {
      if (!a) return ctx.reply(`Format: ${ctx.prefix}cardmarket search <card_id>`)
      const rows = getListings({ cardId: a })
      if (!rows.length) return ctx.reply(`📭 Tidak ada yang jual \`${a}\` sekarang.`)
      return ctx.reply(
        `╭─🔎「 *${a}* 」🔎─╮\n│\n` +
        `${rows.map(listingLine).join('\n')}\n│\n` +
        `│ 💡 Beli: ${ctx.prefix}cardmarket buy <id>\n` +
        `╰────────────────────✦╯`
      )
    }

    const rows = getListings({ limit: 15 })
    if (!rows.length) {
      return ctx.reply(`${HELP}\n\n📭 Belum ada kartu yang dijual.`)
    }

    return ctx.reply(
      `╭─🏪「 *MARKET KARTU* 」🏪─╮\n│\n` +
      `${rows.map(listingLine).join('\n')}\n│\n` +
      `│ 💡 Beli: ${ctx.prefix}cardmarket buy <id>\n` +
      `│ 💡 Jual: ${ctx.prefix}cardmarket list <card_id> <harga>\n` +
      `╰────────────────────✦╯`
    )
  }
}
