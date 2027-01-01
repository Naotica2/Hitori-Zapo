/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * gachaWatcher.js — Tutup lelang kartu yang sudah lewat waktu.
 */
import { settleExpiredAuctions } from './gacha.js'
import { logger } from './logger.js'

const POLL_MS = 30_000

let watcherTimer = null
let isChecking = false

export function startGachaWatcher(client) {
  if (watcherTimer) return

  const tick = async () => {
    if (isChecking) return
    isChecking = true
    try {
      const settled = settleExpiredAuctions()
      for (const res of settled) {
        if (res.unsold) {
          await client.message.send(
            res.seller,
            `🔨 Lelang \`#${res.auctionId}\` berakhir tanpa penawar.\nKartu ${res.cardId} kembali ke koleksimu.`
          ).catch(() => {})
          continue
        }
        await client.message.send(
          res.seller,
          `🔨 *LELANG SELESAI*\n│ 🎴 ${res.cardId} (${res.variant})\n│ 💵 Terjual ${res.price}G (fee ${res.fee}G)`
        ).catch(() => {})
        await client.message.send(
          res.winner,
          `🏆 *KAMU MENANG LELANG*\n│ 🎴 ${res.cardId} (${res.variant})\n│ 💵 ${res.price}G\nCek koleksimu: .mycards`
        ).catch(() => {})
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'Gacha watcher gagal')
    } finally {
      isChecking = false
    }
  }

  void tick()
  watcherTimer = setInterval(tick, POLL_MS)
  if (watcherTimer.unref) watcherTimer.unref()
  logger.info('🔨 Gacha watcher (lelang kartu) aktif')
}

export function stopGachaWatcher() {
  if (!watcherTimer) return
  clearInterval(watcherTimer)
  watcherTimer = null
}
