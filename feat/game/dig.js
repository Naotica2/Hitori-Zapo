/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * dig.js — Minigame cari gold: tambang cepat, 3x gali, ada risiko & jackpot.
 *
 * .dig / .tambang        → mulai tambang (bayar langsung ke wallet)
 * .dig bantuan          → lihat aturan
 *
 * Sengaja TIDAK lewat src/rewards/grant.js karena itu masih stub (log doang),
 * jadi gold di sini masuk lewat core/database.js addReward().
 */
import { addReward } from '../../core/database.js'
import { logger } from '../../core/logger.js'

const MAX_PLAYS_PER_HOUR = 10
const ROUNDS = 3
const PLAYS = (globalThis.HITORI_DIG_PLAYS ??= new Map())

const LOOT = [
  { id: 'kerikil', label: 'Kerikil', emoji: '🪨', weight: 30, gold: [15, 35], text: 'cuma kerikil, tapi lumayan buat jajan' },
  { id: 'tembaga', label: 'Tembaga', emoji: '🥉', weight: 28, gold: [45, 85], text: 'urat tembaga kecil' },
  { id: 'perak', label: 'Perak', emoji: '🥈', weight: 20, gold: [90, 150], text: 'kilau perak di dinding gua' },
  { id: 'emas', label: 'Emas', emoji: '🥇', weight: 14, gold: [170, 280], text: 'bongkahan emas! lumayan banget' },
  { id: 'berlian', label: 'Berlian', emoji: '💎', weight: 6, gold: [320, 480], text: 'BERLIAN! hoki hari ini' },
  { id: 'harta_kuno', label: 'Peti Kuno', emoji: '🏺', weight: 2, gold: [600, 900], text: 'peti peninggalan kuno, isinya banyak' }
]

const JACKPOT = { label: 'JACKPOT', emoji: '🌟', gold: [1200, 2000], weight: 1 }

function pickWeighted(pool) {
  const total = pool.reduce((s, x) => s + x.weight, 0)
  let r = Math.random() * total
  for (const item of pool) {
    r -= item.weight
    if (r <= 0) return item
  }
  return pool[0]
}

function rollGold([min, max]) {
  return Math.floor(min + Math.random() * (max - min + 1))
}

const HELP =
  '╭─⛏️「 *TAMBANG GOLD* 」⛏️─╮\n' +
  '│\n' +
  '│ Kamu dapat 3 kali gali. Tiap gali\n' +
  '│ hasilnya acak: dari kerikil sampai\n' +
  '│ peti kuno. Kadang ada JACKPOT 🌟\n' +
  '│\n' +
  '│ 🎲 Peluang (kira-kira):\n' +
  '│ 🪨 30% • 🥉 28% • 🥈 20%\n' +
  '│ 🥇 14% • 💎 6% • 🏺 2%\n' +
  '│ 🌟 1% jackpot (1.200-2.000G)\n' +
  '│\n' +
  '│ ⏳ Maks 10x sejam, biar tetap seru\n' +
  '│ 💡 Mulai: ketik *.dig*\n' +
  '│\n' +
  '╰────────────────────✦╯'

export default {
  name: 'dig',
  aliases: ['tambang', 'mining', 'gali'],
  tags: 'game',
  cooldown: 8000,
  description: 'Minigame tambang gold: 3x gali, ada jackpot',

  async run(ctx) {
    const arg = (ctx.text || '').trim().toLowerCase()
    if (arg === 'bantuan' || arg === 'help' || arg === '?') {
      return ctx.reply(HELP)
    }

    // Batas main per jam — supaya bukan jadi mesin gold.
    const now = Date.now()
    const times = (PLAYS.get(ctx.sender) ?? []).filter((t) => now - t < 3_600_000)
    if (times.length >= MAX_PLAYS_PER_HOUR) {
      const waitMin = Math.ceil((3_600_000 - (now - times[0])) / 60_000)
      return ctx.reply(`⏳ Kamu udah tambang ${MAX_PLAYS_PER_HOUR}x sejam ini.\nCoba lagi ~${waitMin} menit lagi ya.`)
    }
    times.push(now)
    PLAYS.set(ctx.sender, times)

    await ctx.react('⛏️')

    const lines = []
    let total = 0
    let jackpot = false

    for (let i = 1; i <= ROUNDS; i += 1) {
      const isJackpot = Math.random() < 0.01
      const loot = isJackpot ? JACKPOT : pickWeighted(LOOT)
      if (isJackpot) jackpot = true
      const gold = rollGold(loot.gold)
      total += gold
      lines.push(`│ ${i}. ${loot.emoji} *${loot.label}* — ${gold}G\n│    _${loot.text ?? 'jackpot!'}_`)
    }

    const bal = addReward(ctx.sender, { gold: total })
    logger.info(`⛏️ dig ${ctx.senderNumber ?? ctx.sender}: +${total}G`)

    return ctx.reply(
      `╭─⛏️「 *HASIL TAMBANG* 」⛏️─╮\n│\n` +
      `${lines.join('\n')}\n│\n` +
      `│ 💰 Total: *+${total}G*\n` +
      `│ 🏦 Dompet: ${bal.gold}G\n` +
      (jackpot ? '│ 🌟 *JACKPOT!* Selamat!\n' : '') +
      `│\n│ 💡 Lagi: *.dig* (⏳ maks ${MAX_PLAYS_PER_HOUR}x/jam)\n` +
      `╰────────────────────✦╯`
    )
  }
}
