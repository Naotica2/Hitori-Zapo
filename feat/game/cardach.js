/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * cardach.js — Achievement koleksi kartu.
 *
 * .cardach        → daftar achievement + status
 * .cardach check  → evaluasi ulang & klaim yang baru terbuka
 */
import { getAchievements, checkAchievements } from '../../core/gacha.js'

function fmtGold(n) {
  return Number(n ?? 0).toLocaleString('id-ID')
}

export default {
  name: 'cardach',
  aliases: ['ach', 'achievement', 'pencapaian'],
  tags: 'pokemon',
  cooldown: 3000,
  description: 'Achievement gacha kartu + reward gold',

  async run(ctx) {
    const sub = (ctx.text || '').trim().toLowerCase()

    if (sub === 'check') {
      const newly = checkAchievements(ctx.sender)
      if (!newly.length) {
        return ctx.reply('🔎 Belum ada achievement baru yang terbuka. Terus kumpulkan kartu!')
      }
      const total = newly.reduce((s, a) => s + a.gold, 0)
      return ctx.reply(
        `🏆 *ACHIEVEMENT BARU!*\n\n` +
        newly.map((a) => `│ 🎖️ *${a.label}* — ${a.desc} (+${fmtGold(a.gold)}G)`).join('\n') +
        `\n\n│ 💰 Total bonus: *${fmtGold(total)}G*`
      )
    }

    const all = getAchievements(ctx.sender)
    const done = all.filter((a) => a.unlockedAt).length
    const lines = all.map((a) => {
      const mark = a.unlockedAt ? '✅' : '⬜'
      return `│ ${mark} *${a.label}* — ${a.desc} _($fmtGold(a.gold)}G)_`
    })

    return ctx.reply(
      `╭─🏆「 *ACHIEVEMENT* 」🏆─╮\n│\n` +
      `│ 📊 ${done}/${all.length} terbuka\n│\n` +
      `${lines.join('\n')}\n│\n` +
      `│ 💡 Klaim: ${ctx.prefix}cardach check\n` +
      `╰────────────────────✦╯`
    )
  }
}
