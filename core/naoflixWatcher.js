/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * naoflixWatcher.js — polling `nf_bot_outbox` dari Supabase (ditulis oleh naoflix-worker di boxd)
 * lalu mengirim pesannya ke WhatsApp.
 *
 *   kind 'admin'   -> kirim ke owner (config.staff role owner)
 *   kind 'daily'   -> kirim ke owner (laporan harian)
 *   kind 'release' -> kirim ke grup yang mengaktifkan `.on autonaoflix`
 *
 * Butuh SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY di .env bot (tabel outbox ditutup RLS untuk anon).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import config from '../config.js'
import { logger } from './logger.js'
import { listEnabledGroups } from './groupSettings.js'

const BOT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const POLL_MS = 60_000
const FIRST_DELAY_MS = 10_000
const BATCH = 20

function readDotEnv() {
  const out = {}
  try {
    const raw = readFileSync(join(BOT_ROOT, '.env'), 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const i = t.indexOf('=')
      if (i <= 0) continue
      out[t.slice(0, i).trim()] = t.slice(i + 1).trim()
    }
  } catch {
    // .env tidak ada → tetap pakai process.env
  }
  return out
}

const ENV = { ...readDotEnv(), ...process.env }
const SB_URL = ENV.SUPABASE_URL || ''
const SB_KEY = ENV.SUPABASE_SERVICE_ROLE_KEY || ''

let watcherTimer = null
let isChecking = false
let warnedNoEnv = false
let lastErrLog = 0

function ownerJids() {
  return (config.staff ?? [])
    .filter((entry) => entry.role === 'owner')
    .map((entry) => `${entry.number}@s.whatsapp.net`)
}

function sbHeaders(extra = {}) {
  return {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json',
    ...extra
  }
}

async function sbGetPending() {
  const url = `${SB_URL}/rest/v1/nf_bot_outbox?status=eq.pending&order=id.asc&limit=${BATCH}`
  const res = await fetch(url, { headers: sbHeaders() })
  if (!res.ok) throw new Error(`GET outbox HTTP ${res.status}`)
  const rows = await res.json()
  return Array.isArray(rows) ? rows : []
}

async function sbMarkSent(ids) {
  if (!ids.length) return
  const url = `${SB_URL}/rest/v1/nf_bot_outbox?id=in.(${ids.join(',')})`
  await fetch(url, {
    method: 'PATCH',
    headers: sbHeaders({ Prefer: 'return=minimal' }),
    body: JSON.stringify({ status: 'sent', sent_at: new Date().toISOString() })
  }).catch(() => {})
}

/** Satu putaran polling. Diekspor supaya bisa dites dengan client palsu. */
export async function pollNaoflixOutbox(client) {
  if (isChecking || !client) return
  if (!SB_URL || !SB_KEY) {
    if (!warnedNoEnv) {
      warnedNoEnv = true
      logger.warn(
        '[naoflix] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY kosong di .env bot — watcher outbox WA MATI. Isi lalu restart bot.'
      )
    }
    return
  }
  isChecking = true
  const sentIds = []
  try {
    const rows = await sbGetPending()
    for (const row of rows) {
      const text = row?.payload?.text
      if (!text) {
        sentIds.push(row.id)
        continue
      }
      const targets = row.kind === 'release' ? listEnabledGroups('autonaoflix') : ownerJids()
      if (!targets.length) {
        // tidak ada tujuan (mis. belum ada grup yang .on autonaoflix) → tandai terkirim biar tidak menumpuk
        logger.info(`[naoflix] outbox #${row.id} (${row.kind}) dilewati — belum ada tujuan`)
        sentIds.push(row.id)
        continue
      }
      let ok = false
      for (const jid of targets) {
        try {
          await client.message.send(jid, text)
          ok = true
        } catch (err) {
          logger.warn({ err: err?.message, jid, id: row.id }, '⚠️ [naoflix] Gagal kirim pesan outbox')
        }
      }
      if (ok) {
        logger.info(`[naoflix] outbox #${row.id} (${row.kind}) terkirim ke ${targets.length} tujuan`)
        sentIds.push(row.id)
      }
    }
  } catch (err) {
    const now = Date.now()
    if (now - lastErrLog > 300_000) {
      lastErrLog = now
      logger.warn({ err: err?.message }, '⚠️ [naoflix] gagal polling outbox')
    }
  } finally {
    await sbMarkSent(sentIds).catch(() => {})
    isChecking = false
  }
}

export function startNaoflixWatcher(client) {
  stopNaoflixWatcher()
  logger.info(
    `[naoflix] watcher aktif · poll ${POLL_MS / 1000}s · env ${SB_URL && SB_KEY ? 'lengkap' : 'BELUM DIISI'}`
  )
  setTimeout(() => {
    void pollNaoflixOutbox(client)
  }, FIRST_DELAY_MS)
  watcherTimer = setInterval(() => {
    void pollNaoflixOutbox(client)
  }, POLL_MS)
  watcherTimer.unref?.()
}

export function stopNaoflixWatcher() {
  if (watcherTimer) {
    clearInterval(watcherTimer)
    watcherTimer = null
  }
}
