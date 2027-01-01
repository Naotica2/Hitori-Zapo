/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * cardtrade.js — Tukar & hadiah kartu antar-pemain.
 *
 * .cardtrade offer @user <card_id> [gold]  → tawarkan kartu (+gold opsional)
 * .cardtrade accept <id> | decline <id>    → jawab tawaran
 * .cardgift @user <card_id>                → hadiahkan kartu (maks 3/hari)
 */
import {
  offerTrade, acceptTrade, declineTrade, getPendingTradesFor,
  giftCard
} from '../../core/gacha.js'

function fmtGold(n) {
  return Number(n ?? 0).toLocaleString('id-ID')
}

function num(jid) {
  return String(jid ?? '').split('@')[0].split(':')[0]
}

export default {
  name: 'cardtrade',
  aliases: ['trade', 'tukar', 'cardgift', 'gift'],
  tags: 'pokemon',
  cooldown: 3000,
  description: 'Tukar & hadiahkan kartu ke pemain lain',

  async run(ctx) {
    const [sub = '', ...rest] = (ctx.text || '').trim().split(/\s+/)
    // Alias `.cardgift` / `.gift` membuat ctx.text langsung "@user <id>",
    // jadi mode gift dideteksi dari nama command yang dipakai.
    const invoked = String(ctx.command ?? '').toLowerCase()
    const cmd = invoked === 'cardgift' || invoked === 'gift' ? 'gift' : sub.toLowerCase()

    // .cardgift / .gift @user <card_id>
    if (cmd === 'gift' || cmd === 'hadiah') {
      const parts = cmd === sub.toLowerCase() ? rest : [sub, ...rest]
      const target = ctx.mentioned?.[0]
      const cardId = parts.find((x) => x && !x.startsWith('@'))
      if (!target || !cardId) {
        return ctx.reply(`Format: ${ctx.prefix}cardgift @user <card_id>`)
      }
      const res = giftCard(ctx.sender, target, cardId)
      if (res.error === 'self_gift') return ctx.reply('❌ Tidak bisa hadiah ke diri sendiri.')
      if (res.error === 'not_owned') return ctx.reply(`❌ Kamu tidak punya kartu \`${cardId}\`.`)
      if (res.error === 'locked') return ctx.reply('🔒 Kartu itu sedang dipakai transaksi lain.')
      if (res.error === 'daily_limit') return ctx.reply(`📦 Maksimal ${res.max} hadiah per hari.`)
      if (res.error) return ctx.reply(`❌ Gagal kirim hadiah (${res.error}).`)

      return ctx.reply(
        `🎁 *HADIAH TERKIRIM*\n\n` +
        `│ 🎴 ${res.cardId} (${res.variant})\n` +
        `│ 👤 @${num(target)}\n` +
        `│ 📦 Sisa hadiah hari ini: ${res.remaining}`
      )
    }

    if (cmd === 'offer') {
      const target = ctx.mentioned?.[0]
      const args = rest.filter((x) => !x.startsWith('@'))
      const cardId = args.find((x) => !/^\d+$/.test(x))
      const gold = Number(args.find((x) => /^\d+$/.test(x)) ?? 0)
      if (!target || !cardId) {
        return ctx.reply(
          `Format: ${ctx.prefix}cardtrade offer @user <card_id> [gold]\n` +
          `Contoh: ${ctx.prefix}cardtrade offer @user SV2a-018 500`
        )
      }

      const res = offerTrade(ctx.sender, target, { cardId, gold })
      if (res.error === 'self_trade') return ctx.reply('❌ Tidak bisa trade dengan diri sendiri.')
      if (res.error === 'card_not_owned') return ctx.reply(`❌ Kamu tidak punya kartu \`${cardId}\`.`)
      if (res.error === 'card_locked') return ctx.reply('🔒 Kartu itu sedang dipakai transaksi lain.')
      if (res.error === 'insufficient_gold') {
        return ctx.reply(`😅 Gold tidak cukup. Butuh *${fmtGold(res.needed)}G*, punyamu *${fmtGold(res.have)}G*.`)
      }
      if (res.error) return ctx.reply(`❌ Gagal buat tawaran (${res.error}).`)

      return ctx.reply(
        `🤝 *TAWARAN TUKAR*\n\n` +
        `│ 🆔 \`#${res.tradeId}\`\n` +
        `│ 🎴 ${cardId}${gold ? ` + ${fmtGold(gold)}G` : ''}\n` +
        `│ 👤 ke @${num(target)}\n` +
        `│ ⏳ Berlaku 24 jam\n\n` +
        `Penerima: *${ctx.prefix}cardtrade accept ${res.tradeId}* atau *decline ${res.tradeId}*`
      )
    }

    if (cmd === 'accept') {
      const id = Number(rest[0])
      if (!Number.isInteger(id) || id < 1) return ctx.reply(`Format: ${ctx.prefix}cardtrade accept <id>`)

      const res = acceptTrade(ctx.sender, id)
      if (res.error === 'not_found') return ctx.reply(`❌ Tawaran \`#${id}\` tidak ada.`)
      if (res.error === 'not_target') return ctx.reply('❌ Tawaran itu bukan untukmu.')
      if (res.error === 'not_active') return ctx.reply(`❌ Tawaran sudah ${res.status}.`)
      if (res.error === 'expired') return ctx.reply('⏳ Tawaran sudah kedaluwarsa.')
      if (res.error === 'card_gone') return ctx.reply('❌ Kartu dari pemberi sudah tidak ada.')
      if (res.error === 'offerer_gold_gone') return ctx.reply('❌ Gold pemberi sudah tidak cukup.')
      if (res.error === 'insufficient_gold') {
        return ctx.reply(`😅 Kamu butuh *${fmtGold(res.needed)}G* untuk menerima tawaran ini.`)
      }
      if (res.error) return ctx.reply(`❌ Gagal menerima tawaran (${res.error}).`)

      return ctx.reply(
        `✅ *TUKAR SELESAI*\n\n` +
        `│ 🎴 ${res.cardId ?? '-'} (${res.variant ?? '-'})\n` +
        (res.offerGold ? `│ 💰 Terima ${fmtGold(res.offerGold)}G\n` : '') +
        (res.requestGold ? `│ 💸 Bayar ${fmtGold(res.requestGold)}G\n` : '')
      )
    }

    if (cmd === 'decline') {
      const id = Number(rest[0])
      if (!Number.isInteger(id) || id < 1) return ctx.reply(`Format: ${ctx.prefix}cardtrade decline <id>`)
      const res = declineTrade(ctx.sender, id)
      if (res.error === 'not_found') return ctx.reply(`❌ Tawaran \`#${id}\` tidak ada.`)
      if (res.error === 'not_target') return ctx.reply('❌ Tawaran itu bukan milikmu.')
      if (res.error === 'not_active') return ctx.reply(`❌ Tawaran sudah ${res.status}.`)
      return ctx.reply(`🗑️ Tawaran \`#${id}\` ditolak.`)
    }

    const pending = getPendingTradesFor(ctx.sender)
    if (!pending.length) {
      return ctx.reply(
        `╭─🤝「 *TUKAR KARTU* 」🤝─╮\n│\n` +
        `│ 📭 Tidak ada tawaran masuk.\n│\n` +
        `│ 💡 Tawarkan: ${ctx.prefix}cardtrade offer @user <card_id> [gold]\n` +
        `│ 💡 Hadiah: ${ctx.prefix}cardgift @user <card_id>\n` +
        `╰────────────────────✦╯`
      )
    }

    const lines = pending.map((t) => {
      const give = t.offer_card
        ? `🎴 ${t.offer_card}${t.offer_gold ? ` + ${fmtGold(t.offer_gold)}G` : ''}`
        : `💰 ${fmtGold(t.offer_gold)}G`
      const want = t.request_gold ? ` • minta ${fmtGold(t.request_gold)}G` : ''
      return `│ \`#${t.id}\` dari @${num(t.from_jid)}: ${give}${want}`
    })

    return ctx.reply(
      `╭─🤝「 *TAWARAN MASUK* 」🤝─╮\n│\n` +
      `${lines.join('\n')}\n│\n` +
      `│ 💡 ${ctx.prefix}cardtrade accept <id> • decline <id>\n` +
      `╰────────────────────✦╯`
    )
  }
}
