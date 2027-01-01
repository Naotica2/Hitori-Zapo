/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * grant.js — Grant reward gold/XP/gems untuk game kuis.
 */
import { addReward } from '../../core/database.js'
import { logger } from '../../core/logger.js'
import { REWARD_PRESETS } from './schema.js'

/**
 * Grant reward ke user setelah menang game.
 * Return saldo terbaru, atau null kalau game tak punya preset.
 */
export async function grantReward(client, chat, userJid, gameType) {
  const reward = REWARD_PRESETS[gameType]
  if (!reward) return null

  const bal = addReward(userJid, reward)
  logger.info(
    `💰 reward ${gameType} -> ${userJid}: +${reward.gold}G, +${reward.xp}XP (saldo ${bal.gold}G)`
  )

  try {
    await client.message.send(chat, {
      extendedTextMessage: {
        text: `🎁 *+${reward.gold}G* • +${reward.xp}XP\n💰 Dompet: ${bal.gold}G`,
        contextInfo: { mentionedJid: [userJid] }
      }
    })
  } catch { /* notif gagal bukan alasan gagal grant */ }

  return bal
}
