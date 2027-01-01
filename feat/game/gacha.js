/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * gacha.js — Buka pack kartu Pokémon TCG.
 *
 * .gacha                    → menu pack + saldo
 * .gacha open <pack>        → buka pack
 * .gacha daily              → klaim gold harian
 * .gacha stats              → statistik pull
 */
import { getBalance } from '../../core/database.js'
import { listPacks, openPack, claimDaily, getStats, claimStarter } from '../../core/gacha.js'
import { downloadCardImage } from '../../scraper/TCGDEX.js'
import { TIERS } from '../../src/gacha/rarity.js'

const PACK_PULL_CAP = 5

function fmtGold(n) {
  return Number(n ?? 0).toLocaleString('id-ID')
}

function cardCaption(card) {
  const tier = TIERS[card.tier] ?? TIERS.common
  const variantTag = card.variant !== 'normal' ? ` • ${card.variant.toUpperCase()}` : ''
  const market = card.market?.usd
    ? `\n│ 📈 Pasar: ≈ $${Number(card.market.usd).toFixed(2)}`
    : ''

  return (
    `╭─${tier.icon}「 *${tier.label}* 」${tier.icon}─╮\n` +
    `│ 🎴 *${card.name}*${variantTag}\n` +
    `│ 🔖 ID: \`${card.id}\`\n` +
    (card.hp ? `│ ❤️ HP: ${card.hp} • ⚡ ${card.types.join('/') || '-'}\n` : '') +
    (card.set ? `│ 📦 Set: ${card.set.name}\n` : '') +
    `│ 💵 Nilai: *${fmtGold(card.value)}G*${market}\n` +
    `╰────────────────────✦╯`
  )
}

function menuText(ctx, packs, gold) {
  const lines = packs.map(
    (p) => `│ 🎴 *${p.name}* \`${p.id}\` — *${fmtGold(p.price)}G* (${p.pulls} kartu)\n│    _${p.desc}_`
  )

  return (
    `╭─🎴「 *GACHA POKÉMON TCG* 」🎴─╮\n` +
    `│\n` +
    `│ 💰 Gold-mu: *${fmtGold(gold)}G*\n` +
    `│\n` +
    `${lines.join('\n')}\n` +
    `│\n` +
    `│ 💡 Buka: ${ctx.prefix}gacha open <pack_id>\n` +
    `│ 🃏 Koleksi: ${ctx.prefix}mycards\n` +
    `│ 🏪 Market: ${ctx.prefix}cardmarket\n` +
    `│ 🎁 Harian: ${ctx.prefix}gacha daily\n` +
    `╰────────────────────✦╯`
  )
}

export default {
  name: 'gacha',
  aliases: ['gachapack', 'tcg', 'pokemon'],
  tags: 'pokemon',
  cooldown: 5000,
  description: 'Buka pack kartu Pokémon TCG + klaim gold harian',
  async run(ctx) {
    const [sub = '', arg = ''] = (ctx.text || '').trim().split(/\s+/)
    const cmd = sub.toLowerCase()

    if (cmd === 'daily') {
      const res = claimDaily(ctx.sender)
      if (res.error === 'cooldown') {
        const hours = Math.ceil(res.remainingMs / 3_600_000)
        return ctx.reply(`🎁 Klaim harian berikutnya ~${hours} jam lagi. Streak kamu: ${res.streak}`)
      }
      return ctx.reply(
        `🎁 *KLAIM HARIAN*\n\n` +
        `│ 💰 +${fmtGold(res.reward)}G\n` +
        `│ 🔥 Streak: ${res.streak} hari\n` +
        `│ 💰 Dompet: ${fmtGold(res.gold)}G`
      )
    }

    if (cmd === 'stats') {
      const s = getStats(ctx.sender)
      const tiers = s.byTier
        .map((t) => `│ ${TIERS[t.tier]?.icon ?? '•'} ${t.c ?? 0}x ${TIERS[t.tier]?.label ?? t.tier}`)
        .join('\n')
      return ctx.reply(
        `📊 *STATISTIK GACHA*\n\n` +
        `│ 🎴 Total pull: ${s.totalPulls}\n` +
        `│ 🗂️ Kartu unik: ${s.uniqueCards}\n` +
        `│ ✨ Dust: ${fmtGold(s.dust)}\n` +
        (tiers ? `│\n${tiers}\n` : '') +
        `╰─────────────✦`
      )
    }

    if (cmd === 'open') {
      if (!arg) return ctx.reply(`Format: ${ctx.prefix}gacha open <pack_id>`)
      await ctx.react('🎴')

      const res = await openPack(ctx.sender, arg)
      if (res.error === 'pack_not_found') {
        const ids = res.packs.map((p) => `\`${p.id}\``).join(', ')
        return ctx.reply(`❌ Pack "${arg}" tidak ada.\nPilihan: ${ids}`)
      }
      if (res.error === 'insufficient_gold') {
        return ctx.reply(
          `😅 Gold-mu tidak cukup.\nButuh *${fmtGold(res.needed)}G*, punyamu *${fmtGold(res.have)}G*.\n` +
          `Klaim harian: ${ctx.prefix}gacha daily`
        )
      }
      if (res.error) return ctx.reply(`❌ Gagal buka pack (${res.error}).`)

      for (const card of res.cards.slice(0, PACK_PULL_CAP)) {
        const img = await downloadCardImage(card).catch(() => null)
        if (!img) {
          await ctx.reply(`${cardCaption(card)}\n_(gambar kartu tidak tersedia)_`)
          continue
        }
        await ctx.client.message.send(ctx.chat, {
          type: 'image',
          media: img.buffer,
          mimetype: img.mimetype,
          caption: cardCaption(card)
        })
      }

      const best = res.cards.slice().sort((a, b) => b.value - a.value)[0]
      return ctx.reply(
        `✅ *${res.pack.name}* selesai — ${res.cards.length} kartu\n` +
        `│ 🏆 Terbaik: ${TIERS[best.tier]?.icon ?? '•'} *${best.name}* (${fmtGold(best.value)}G)\n` +
        `│ 💸 Biaya: ${fmtGold(res.spent)}G • 💰 Sisa: ${fmtGold(res.gold)}G`
      )
    }

    const bal = getBalance(ctx.sender)
    const starter = bal.gold === 0 ? claimStarter(ctx.sender) : { claimed: false }
    const gold = starter.claimed ? starter.gold : bal.gold

    return ctx.reply(
      (starter.claimed
        ? `🎁 *Modal awal untukmu: +${fmtGold(starter.amount)}G!*\nSelamat datang, kolektor baru.\n\n`
        : '') + menuText(ctx, listPacks(), gold)
    )
  }
}
