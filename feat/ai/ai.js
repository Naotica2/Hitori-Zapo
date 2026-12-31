/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * ai.js — Hitori AI assistant (Smart Hybrid code/HTML delivery + file protocol)
 */
import fs from 'node:fs'
import path from 'node:path'
import config from '../../config.js'
import { LANGS, parseMarkdown } from '../../lib/highlight.js'
import { extractTextFromMessage, getQuotedMessage } from '../../lib/media.js'
import { extractTargetMediaInput, analyzePdf, transcribeAudio, fetchImageUrlAsDataUri } from '../../lib/aiMultimodal.js'
import { logger } from '../../core/logger.js'
import { runToolAgent } from '../../lib/aiAgent.js'
import { cleanAndroidMarkup } from '../../scraper/CHATGPT.js'
import {
  assertSafePublicUrl,
  isSensitiveRepoPath,
  redactSecrets,
  safePublicFetch,
  wrapUntrustedContent
} from '../../lib/security.js'
import {
  VIEW_CODE_LIMIT,
  SPLIT_CHUNK_LIMIT,
  buildPreviewCodeSub,
  deliverSmartCode,
  extractDeliveryMode,
  resolveCodeExt,
  sendCodeDocument,
  sendSubRich,
  splitCodeChunks,
  subCode,
  subTable,
  subText
} from '../../lib/aiRich.js'
import { sendRichHtml } from '../../lib/richHtml.js'

const MAX_TEXT = 3500
const MAX_CTX = 5000
const MEM = (globalThis.HITORI_AI_MEM ??= new Map())
const MEM_CAP = 8
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000
const MAX_ACTIVE_SESSIONS = 100

function getSessionTtlMs() {
  const custom = Number(process.env.HITORI_AI_SESSION_TTL_MS)
  return Number.isFinite(custom) && custom > 0 ? custom : SESSION_IDLE_TTL_MS
}

function getActiveSession(memKey, now = Date.now()) {
  const entry = MEM.get(memKey)
  if (!entry) return null

  // Kompatibilitas bila ada format lama berupa Array di RAM saat hot-reload
  if (Array.isArray(entry)) {
    const wrapped = { turns: entry.slice(-MEM_CAP), doc: null, lastSummary: '', updatedAt: now }
    MEM.set(memKey, wrapped)
    return wrapped
  }

  if (now - (entry.updatedAt || 0) > getSessionTtlMs()) {
    MEM.delete(memKey)
    return null
  }
  return entry
}

function saveSessionTurn(
  memKey,
  { userContent, assistantText, doc = undefined, lastSummary = undefined, isDocTurn = false },
  now = Date.now()
) {
  const existing = getActiveSession(memKey, now) || { turns: [], doc: null, lastSummary: '', updatedAt: now }
  const turns = [...(existing.turns || [])]
  if (userContent) turns.push({ role: 'user', content: String(userContent), ...(isDocTurn ? { isDocTurn: true } : {}) })
  if (assistantText) {
    turns.push({ role: 'assistant', content: String(assistantText).slice(0, 1400), ...(isDocTurn ? { isDocTurn: true } : {}) })
  }
  while (turns.length > MEM_CAP) turns.shift()

  const nextEntry = {
    turns,
    doc: doc !== undefined ? doc : existing.doc,
    lastSummary: lastSummary !== undefined ? lastSummary : existing.lastSummary,
    updatedAt: now
  }

  // Re-insert untuk LRU eviction ketika sesi aktif melebihi batas RAM
  MEM.delete(memKey)
  MEM.set(memKey, nextEntry)

  const ttl = getSessionTtlMs()
  for (const [k, v] of MEM.entries()) {
    const ts = Array.isArray(v) ? now : (v?.updatedAt || 0)
    if (now - ts > ttl || MEM.size > MAX_ACTIVE_SESSIONS) {
      if (k !== memKey) MEM.delete(k)
    }
    if (MEM.size <= MAX_ACTIVE_SESSIONS && now - ts <= ttl) break
  }
}

const DOC_FOLLOWUP_RE =
  /\b(pdf|dokumen|document|file|berkas|lampiran|vn|voice\s*note|rekaman|audio|transkrip|halaman|page|bab|pasal|tabel|paragraf|crosscheck|cross[\s-]?check|cek\s+ulang|cek\s+lagi|periksa\s+(?:ulang|lagi)|baca\s+(?:ulang|lagi)|koreksi|revisi|kelewatan|terlewat|kelewat|kurang\s+lengkap|belum\s+semua|lengkapi|lengkapin|selengkapnya|bagian\s+lain|detail(?:kan|in)?|rangkum\s+ulang|terjemah(?:kan|in)|isi(?:nya)?\s+(?:itu|tadi|tersebut|semua))\b/i

const DOC_ANAPHORA_RE = /\b(itu|tadi|tersebut|barusan|di\s+atas)\b/i

export function isFollowUpOnCachedDoc(query, cachedDoc, { quotedText = '', hasUrl = false } = {}) {
  if (!cachedDoc) return false
  const cleanQ = String(query || '').trim()
  if (!cleanQ) return false
  if (hasUrl) return false

  if (quotedText) {
    const fileBase = String(cachedDoc.fileName || '').toLowerCase()
    const mentionsFile = fileBase && quotedText.toLowerCase().includes(fileBase)
    if (!mentionsFile && !DOC_FOLLOWUP_RE.test(cleanQ)) return false
  }

  if (DOC_FOLLOWUP_RE.test(cleanQ)) return true

  // Jika kata tanya mengarah ke dokumen sebelumnya tanpa membawa topik baru jelas
  if (
    DOC_ANAPHORA_RE.test(cleanQ) &&
    !/\b(vps|pm2|server|ram|cpu|ingatkan|remind|pengingat|cuaca|berita|harga)\b/i.test(cleanQ)
  ) {
    return true
  }

  return false
}

const isCodeRequest = (q) =>
  /\b(kode|code|html|css|javascript|script|game|snake|tetris|flappy|web|program|bot|plugin)\b/i.test(q)

// Nama file yang disebut user bisa tanpa titik: "chatgpt js", "file orca", "ai.js"
const FILE_EXT_RE = '(?:js|mjs|cjs|json|html?|py|md|sh|ya?ml|ts|txt|php|lua|java|kt|dart|rb|c|cpp|h|go|rs|sql|ini|toml|cfg|conf)'

function detectFilePhrase(query) {
  // Pola paling kuat dulu: path ber-ekstensi -> nama ber-ekstensi -> "<kata> <ekstensi>"
  const strong =
    query.match(new RegExp(`([\\w@.-]+(?:\\/[\\w@.-]+)+\\.(${FILE_EXT_RE}))`, 'i')) ||
    query.match(new RegExp(`([\\w@.-]+\\.(${FILE_EXT_RE}))\\b`, 'i')) ||
    query.match(new RegExp(`\\b(?:file|berkas|sourc\\w*)\\s+([\\w@./-]+?)\\s+(${FILE_EXT_RE})\\b`, 'i'))
  if (strong) return strong
  // "chatgpt js" / "orca js": wajib ada kata perintah di depan supaya tidak salah tangkap kalimat biasa
  if (/\b(file|berkas|cek|baca|lihat|ambil|kasih|kirim|tunjuk|show|display|source)\b/i.test(query)) {
    return query.match(new RegExp(`\\b([\\w@-]{3,})\\s+(${FILE_EXT_RE})\\b`, 'i'))
  }
  return null
}

async function loadAiConfig() {
  try {
    const mod = await import('../../config/ai/orca.js')
    return {
      orca: mod.orca,
      persona: mod.HITORI_PERSONA || `Kamu adalah ${config.botName} AI assistant yang ramah dan membantu.`,
      ORCA_CONFIG: mod.ORCA_CONFIG || {},
      jina: mod.jina
    }
  } catch {
    return null
  }
}

function buildFileSummaryRows(file) {
  return [
    ['Properti', 'Nilai'],
    ['Nama', file.name],
    ['Path', file.safe],
    ['Bahasa', LANGS[file.ext] || file.ext],
    ['Ukuran', `${(file.code.length / 1024).toFixed(1)} KB`],
    ['Baris', String(file.code.split('\n').length)]
  ]
}

function formatSearch(text) {
  const items = []
  const re = /\[(\d+)\] Title:\s*(.+)\n\[\1\] URL Source:\s*(.+)(?:\n\[\1\] Description:\s*(.+))?/g
  let m
  while ((m = re.exec(text))) {
    items.push({
      n: m[1],
      title: m[2].trim(),
      url: m[3].trim(),
      desc: (m[4] || '').trim()
    })
  }
  if (!items.length) return null

  return items
    .slice(0, 6)
    .map((it) => `*${it.n}. ${it.title}*\n${it.url}${it.desc ? `\n${it.desc}` : ''}`)
    .join('\n\n')
    .trim()
}

function chunkText(t, n) {
  const parts = []
  for (let i = 0; i < t.length; i += n) parts.push(t.slice(i, i + n))
  return parts
}

const SKIP_DIR = new Set(['node_modules', '.git', 'session', 'tmp', 'dist', 'coverage'])

function walk(dir, out = [], depth = 0) {
  if (depth > 5) return out
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (SKIP_DIR.has(e.name) || e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out, depth + 1)
    else out.push(p)
  }
  return out
}

function detectFile(query) {
  const m = detectFilePhrase(query)
  if (!m) return null

  const cwd = process.cwd()
  const rawWant = path.normalize(m[1])
  const wantBase = path.basename(rawWant).toLowerCase()
  const baseNoExt = wantBase.replace(/\.[a-z0-9]+$/i, '')
  // "chatgpt js" -> cari basename yang diawali "chatgpt" (chatgpt.js / CHATGPT.js)
  const looseBase = m[2] ? baseNoExt.replace(/[^a-z0-9]+/g, '') : null
  const wantExt = m[2] ? String(m[2]).toLowerCase() : ''

  const loose = []
  const candidates = [path.resolve(cwd, rawWant)]
  for (const f of walk(cwd)) {
    const b = path.basename(f).toLowerCase()
    const bn = b.replace(/[^a-z0-9]+/g, '')
    if (
      path.relative(cwd, f).endsWith(rawWant) ||
      b === wantBase ||
      b.startsWith(`${baseNoExt}.`)
    ) {
      candidates.push(f)
    } else if (looseBase && bn.startsWith(looseBase)) {
      loose.push(f)
    }
  }
  // Kandidat "longgar" diurutkan: ekstensi cocok dulu (mis. "chatgpt js" -> .js), lalu nama terpendek
  if (loose.length) {
    loose.sort((a, b) => {
      const ea = path.extname(a).slice(1).toLowerCase() === wantExt ? 0 : 1
      const eb = path.extname(b).slice(1).toLowerCase() === wantExt ? 0 : 1
      if (ea !== eb) return ea - eb
      return path.basename(a).length - path.basename(b).length
    })
    candidates.push(...loose)
  }

  for (const c of candidates) {
    if (c !== cwd && c.startsWith(cwd + path.sep)) {
      const rel = path.relative(cwd, c)
      if (isSensitiveRepoPath(rel)) continue
      try {
        if (!fs.statSync(c).isFile()) continue
        const raw = fs.readFileSync(c)
        if (raw.includes(0)) continue
        return {
          safe: rel,
          name: path.basename(c),
          code: raw.toString('utf8'),
          ext: (path.extname(c).slice(1) || 'txt').toLowerCase()
        }
      } catch {}
    }
  }
  return null
}

function extractUrl(query) {
  let url = null

  const withScheme = query.match(/https?:\/\/\S+/i)
  if (withScheme) {
    url = withScheme[0]
  } else {
    const bare = query.match(
      /(?:^|\s)((?:www\.)?(?:[\w-]+\.)+(?:com|net|org|id|io|ai|co|dev|me|info|xyz|us|my|sg|to|app|gg|tv|cc)(?:\/\S*)?)(?=\s|$)/i
    )
    if (bare) url = 'https://' + bare[1]
  }

  if (url) url = url.replace(/[?!.,;:)'"\]]+$/g, '')
  return url
}

async function readPage(url, jina) {
  try {
    const safeUrl = await assertSafePublicUrl(url)
    if (jina?.read) {
      const viaJina = await jina.read(safeUrl.toString(), MAX_CTX)
      if (viaJina) return viaJina
    }

    const res = await safePublicFetch(safeUrl.toString(), { timeoutMs: 15_000 })
    if (!res.contentType.includes('html')) return res.text.slice(0, MAX_CTX)

    const text = res.text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return text.slice(0, MAX_CTX)
  } catch (err) {
    return { blockedError: err?.message || 'Gagal membaca URL' }
  }
}

function realTimeContext() {
  const now = new Date()
  const hari = now.toLocaleDateString('id-ID', { weekday: 'long', timeZone: 'Asia/Jakarta' })
  const tgl = now.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' })
  const jam = now.toLocaleString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })
  return (
    `\n\nKONTEKS WAKTU REAL-TIME: Hari ini ${hari}, ${tgl}, jam ${jam} (zona Asia/Jakarta). ` +
    'Pakai ini kalau ditanya soal waktu, tanggal, atau kabar terbaru.'
  )
}

function extractPartsWithHtmlFallback(rawText) {
  const parts = parseMarkdown(rawText)
  if (parts.some((p) => p.type === 'code')) return parts

  const rawHtmlMatch =
    rawText.match(/(<!doctype\s+html[\s\S]*<\/html>|<html[\s\S]*<\/html>)/i) ||
    rawText.match(/(<!doctype\s+html[\s\S]{200,}|<html[\s\S]{200,})/i)

  if (!rawHtmlMatch) return parts

  const idx = rawHtmlMatch.index ?? 0
  const htmlCode = rawHtmlMatch[1].trim()
  const before = rawText.slice(0, idx).trim()
  const after = rawText.slice(idx + rawHtmlMatch[0].length).trim()

  const merged = []
  if (before) merged.push({ type: 'text', text: before })
  merged.push({ type: 'code', lang: 'html', code: htmlCode })
  if (after) merged.push({ type: 'text', text: after })
  return merged
}

function isFullHtmlDocument(lang, code) {
  const ext = resolveCodeExt(lang)
  if (ext !== 'html') return false
  return /<!doctype\s+html|<html|<canvas|<script/i.test(code) || code.length > 800
}

function deriveCodeFileName(code, lang, query, index) {
  const ext = resolveCodeExt(lang)
  const titleMatch = ext === 'html' ? code.match(/<title>([^<]{1,40})<\/title>/i)?.[1] : ''
  const rawSlug = (titleMatch || query || 'hitori-code')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const base = rawSlug || 'hitori-code'
  return `${base}${index > 0 ? `-${index + 1}` : ''}.${ext}`
}

function buildSelfContainedHtml(parsedParts) {
  const htmlBlocks = []
  const cssBlocks = []
  const jsBlocks = []

  for (const part of parsedParts) {
    if (part.type !== 'code') continue
    const ext = resolveCodeExt(part.lang)
    if (ext === 'html') htmlBlocks.push(part.code)
    else if (ext === 'css') cssBlocks.push(part.code)
    else if (ext === 'js' || ext === 'mjs') jsBlocks.push(part.code)
  }

  if (htmlBlocks.length === 0) return null

  const primary = htmlBlocks.sort((a, b) => b.length - a.length)[0]
  if (cssBlocks.length === 0 && jsBlocks.length === 0 && /<html|<body|<script/i.test(primary)) {
    return primary
  }

  const styleTag = cssBlocks.length ? `<style>\n${cssBlocks.join('\n')}\n</style>` : ''
  const scriptTag = jsBlocks.length ? `<script>\n${jsBlocks.join('\n')}\n</script>` : ''

  if (/<html[\s>]/i.test(primary)) {
    let merged = primary
    if (styleTag) {
      merged = /<\/head>/i.test(merged)
        ? merged.replace(/<\/head>/i, `${styleTag}\n</head>`)
        : `${styleTag}\n${merged}`
    }
    if (scriptTag) {
      merged = /<\/body>/i.test(merged)
        ? merged.replace(/<\/body>/i, `${scriptTag}\n</body>`)
        : `${merged}\n${scriptTag}`
    }
    return merged
  }

  return [
    '<!DOCTYPE html>',
    '<html lang="id">',
    '<head>',
    '<meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">',
    '<title>Hitori Web App</title>',
    styleTag,
    '</head>',
    '<body>',
    primary,
    scriptTag,
    '</body>',
    '</html>'
  ]
    .filter(Boolean)
    .join('\n')
}

const footer = () => `\n> _*Powered by ${config.botName}*_`

export default {
  name: 'ai',
  aliases: ['hitori', 'ask', 'tanya', 'agent'],
  tags: 'ai',
  cooldown: 4000,
  description: 'AI Agent ber-tool & Multimodal (Foto, Stiker, Video/GIF, Voice Note, PDF/Dokumen Office, URL gambar, Pengingat)',

  async run(ctx) {
    const { cleanText: rawQuery, mode: deliveryMode, wantRichHtml } = extractDeliveryMode(ctx.text || '')
    const quotedText = extractTextFromMessage(getQuotedMessage(ctx)).trim()
    const query = rawQuery
    const memKey = `${ctx.chat || 'dm'}:${ctx.sender || 'anon'}`

    const sessionState = getActiveSession(memKey)

    if (/^(reset|mulai( ulang)?|lupakan)/i.test(query)) {
      MEM.delete(memKey)
      MEM.delete(ctx.sender)
      return ctx.reply(`🧠 Sesi ${config.botName} AI di chat ini di-reset (termasuk memori PDF/dokumen aktif).`)
    }

    let media = null
    try {
      media = await extractTargetMediaInput(ctx)
    } catch (mediaErr) {
      return ctx.reply('⚠️ ' + String(mediaErr?.message || mediaErr))
    }

    if (!query && !media && !quotedText) {
      return ctx.reply(
        `🤖 *${config.botName.toUpperCase()} AI AGENT*\n\n` +
          'Mau ngobrol apa, Kak?\n\n' +
          '*Fitur Chat & Tool Agent:*\n' +
          '• `.ai siapa kamu?`\n' +
          '• `.ai ingatkan aku 15m lagi matikan kompor`\n' +
          '• `.ai cari berita teknologi hari ini`\n' +
          '• `.ai rangkum https://...` _(anti-SSRF)_\n' +
          '• `.ai buatkan game html snake` _(auto file `.html` jika panjang)_\n\n' +
          '*Multimodal (Reply / Kirim Media):*\n' +
          '• Reply *Foto* + `.ai jelaskan gambar ini`\n' +
          '• Reply *Stiker* + `.ai ini karakter apa?`\n' +
          '• Reply *Video / GIF* + `.ai jelaskan isi videonya`\n' +
          '• Reply *Voice Note / Audio* + `.ai rangkum poin pentingnya`\n' +
          '• Reply *PDF / Dokumen (txt, md, csv, json, docx, xlsx, pptx)* + `.ai ringkas & terjemahkan`\n' +
          '• `.ai apa isi gambar ini https://...jpg` _(URL gambar langsung)_\n' +
          '• Reply *Pesan Teks / AI* + `.ai jelaskan lebih lanjut`\n' +
          '• `.ai reset` _(mulai sesi baru)_'
      )
    }

    const aiCfg = await loadAiConfig()
    if (!aiCfg?.orca) {
      return ctx.reply(
        '⚠️ Provider AI belum dikonfigurasi.\n' +
          'Tambahkan file `config/ai/orca.js` terlebih dahulu untuk mengaktifkan fitur `.ai`.'
      )
    }

    const { orca, persona, ORCA_CONFIG, jina } = aiCfg
    await ctx.react('🤖')

    let pageRaw = null
    let searchRaw = null

    try {
      const file = query && ctx.isOwner && !media ? detectFile(query) : null

      if (file && /\b(ambil(kan|in)?|kirim(kan)?|lihat|tunjuk(in)?|show|display|kasih)\b/i.test(query)) {
        await deliverSmartCode(ctx, {
          code: file.code,
          fileName: file.name,
          ext: file.ext,
          mode: deliveryMode,
          headerText:
            `🤖 *${config.botName.toUpperCase()} AI* — _File Protocol_\n` +
            `✅ File \`${file.name}\` siap!\n\n📄 *Isi File:*`,
          summaryRows: buildFileSummaryRows(file),
          footerText: footer()
        })

        await ctx.react('📎')
        return
      }

      if ((media?.kind === 'image' || media?.kind === 'frames') && !ORCA_CONFIG.visionModel) {
        return ctx.reply(
          '👁️ Model vision belum dikonfigurasi pada `config/ai/orca.js`.\n' +
            'Format kirim gambar sudah benar, tinggal aktifkan `ORCA_CONFIG.visionModel`.'
        )
      }

      // Jalur khusus PDF multimodal (ChatGPT -> Gemini -> Ekstrak teks lokal)
      // Juga aktif otomatis saat user menanyakan lanjutan/crosscheck PDF pada sesi aktif (<30 mnt)
      const directUrl = query ? extractUrl(query) : null
      const reuseCachedPdf =
        !media &&
        sessionState?.doc?.kind === 'pdf' &&
        isFollowUpOnCachedDoc(query, sessionState.doc, { quotedText, hasUrl: Boolean(directUrl) })

      if (media?.kind === 'pdf' || reuseCachedPdf) {
        const pdfDoc = media?.kind === 'pdf'
          ? { kind: 'pdf', fileName: media.fileName, buffer: media.buffer }
          : sessionState.doc
        const pdfRes = await analyzePdf(pdfDoc.buffer, pdfDoc.fileName, query, {
          orca,
          cfg: ORCA_CONFIG,
          persona,
          previousSummary: reuseCachedPdf ? sessionState.lastSummary : ''
        })

        saveSessionTurn(memKey, {
          userContent: `[PDF: ${pdfDoc.fileName}] ${query || 'Ringkas PDF ini secara menyeluruh'}`,
          assistantText: pdfRes.text,
          doc: pdfDoc,
          lastSummary: pdfRes.text,
          isDocTurn: true
        })

        const pdfSubs = [
          subText(
            `🤖 *${config.botName.toUpperCase()} AI* — _${pdfRes.modeLabel}${pdfRes.provider ? ` • ${pdfRes.provider}` : ''}_` +
              `\n📄 File: \`${pdfDoc.fileName}\`${reuseCachedPdf ? ' _(memori sesi aktif)_' : ''}`
          ),
          ...chunkText(pdfRes.text.trim(), MAX_TEXT).slice(0, 6).map(subText),
          subText(footer())
        ]
        await sendSubRich(ctx, pdfSubs)
        await ctx.react('✨')
        return
      }

      let sttInfo = null
      let audioTranscript = ''
      let reusedCachedDoc = null
      if (media?.kind === 'audio') {
        const stt = await transcribeAudio(media.buffer, media.mime, ORCA_CONFIG)
        audioTranscript = stt.transcript
        sttInfo = stt.provider
      } else if (
        !media &&
        (sessionState?.doc?.kind === 'audio' || sessionState?.doc?.kind === 'textdoc') &&
        isFollowUpOnCachedDoc(query, sessionState.doc, { quotedText, hasUrl: Boolean(directUrl) })
      ) {
        reusedCachedDoc = sessionState.doc
      }

      const toolContext = []

      if (file) {
        toolContext.push(`FILE INTERNAL BOT: ${file.safe}\n"""\n${file.code.slice(0, MAX_CTX)}\n"""`)
      }

      const url = directUrl
      // URL gambar langsung (mis. .ai apa isi gambar ini https://...jpg) -> unduh & kirim ke vision
      if (url && /\.(?:png|jpe?g|webp|gif|bmp)(?:\?|#|$)/i.test(url)) {
        try {
          const dataUri = await fetchImageUrlAsDataUri(url)
          media = { kind: 'image', mime: 'image/*', dataUri, sourceKind: 'url-image' }
        } catch (err) {
          toolContext.push(
            `CATATAN: URL gambar ${url} gagal diunduh (${String(err?.message || err)}). ` +
              'Jangan mengarang isinya; jelaskan secara jujur ke user.'
          )
        }
      }

      if (url && !media) {
        const pageRes = await readPage(url, jina)
        if (typeof pageRes === 'string' && pageRes) {
          pageRaw = pageRes
          toolContext.push(`KONTEN URL ${url}:\n${wrapUntrustedContent(`url:${url}`, pageRes, MAX_CTX)}`)
        } else {
          const reason = pageRes?.blockedError || 'diblokir situs/rate-limit'
          toolContext.push(
            `CATATAN: konten URL ${url} gagal diambil (${reason}). ` +
              'Jangan mengarang isinya; jelaskan secara jujur ke user.'
          )
        }
      } else if (query && /\b(cari(in)?|search|googling|google)\b/i.test(query) && jina?.search) {
        const q = query.replace(/\b(cari(in)?|search|googling|google)\b\s*/i, '').trim() || query
        searchRaw = await jina.search(q, MAX_CTX)
        if (searchRaw) {
          toolContext.push(`HASIL SEARCH WEB LIVE:\n${wrapUntrustedContent('web_search', searchRaw, MAX_CTX)}`)
        }
      }

      const messages = [{ role: 'system', content: persona + realTimeContext() }]
      // Jika user me-reply pesan tertentu (mis. pesan NaoFlix), fokuskan konteks pada pesan yang di-reply
      // agar topik lama di MEM tidak menabrak/membajak konteks reply tersebut.
      // Jika pertanyaan baru tidak membahas PDF/dokumen aktif, saring riwayat isDocTurn agar PDF tidak ikut dimention.
      const hist = quotedText
        ? []
        : (sessionState?.turns || [])
            .filter((t) => reusedCachedDoc || !t.isDocTurn)
            .map(({ role, content }) => ({ role, content }))
      messages.push(...hist)

      if (toolContext.length) {
        messages.push({
          role: 'system',
          content: 'KONTEKS LIVE (pakai sebagai rujukan):\n\n' + toolContext.join('\n\n')
        })
      }

      const effectiveQuery =
        quotedText && media?.kind !== 'audio' && media?.kind !== 'textdoc' && !reusedCachedDoc
          ? (query
              ? `${query}\n\n[PESAN YANG SEDANG DI-REPLY USER — JADIKAN KONTEKS UTAMA]\n` +
                wrapUntrustedContent('quoted_reply', quotedText, 4000)
              : `Jelaskan, rangkum, atau tanggapi pesan berikut dalam bahasa Indonesia:\n\n` +
                wrapUntrustedContent('quoted_reply', quotedText, 4000))
          : query

      let userContent
      let modeLabel = 'Chat Mode'
      let activeDocToCache = undefined
      if (media?.kind === 'image') {
        modeLabel = media.sourceKind === 'sticker'
          ? 'Sticker Vision'
          : media.sourceKind === 'sticker-animated'
            ? 'Sticker Animasi Vision'
            : 'Vision Mode'
        userContent = orca.visionMessage(
          media.dataUri,
          effectiveQuery || 'Deskripsiin gambar atau dokumen foto ini dengan detail dan terstruktur dalam bahasa Indonesia.'
        )
      } else if (media?.kind === 'frames') {
        modeLabel = `Video • ${media.frames.length} frame`
        userContent = orca.visionFramesMessage(
          media.frames.map((f) => f.dataUri),
          (effectiveQuery || 'Jelaskan isi video ini (adegan, teks, aktivitas, objek) secara detail dalam bahasa Indonesia.') +
            `\n\n(Video ${media.seconds ? `${media.seconds} detik, ` : ''}${media.frames.length} frame diambil merata dari awal sampai akhir.)`
        )
      } else if (media?.kind === 'audio') {
        modeLabel = `Voice Note • ${sttInfo}`
        activeDocToCache = { kind: 'audio', fileName: 'voice-note', textContent: audioTranscript }
        const task =
          query ||
          'Ringkas poin-poin inti dari transkrip voice note berikut secara jelas dalam bahasa Indonesia.'
        userContent = {
          role: 'user',
          content:
            `${task}\n\n` +
            `Transkrip Voice Note (${media.seconds ? `${media.seconds}s` : 'audio'}):\n` +
            wrapUntrustedContent('voice_note', audioTranscript, 6000)
        }
      } else if (media?.kind === 'textdoc') {
        modeLabel = `Dokumen • ${media.fileName}`
        activeDocToCache = { kind: 'textdoc', fileName: media.fileName, textContent: media.textContent }
        const task =
          query ||
          `Ringkas isi dokumen "${media.fileName}" dan jelaskan poin terpentingnya dalam bahasa Indonesia.`
        userContent = {
          role: 'user',
          content:
            `${task}\n\n` +
            `Isi File (${media.fileName}):\n` +
            wrapUntrustedContent(`file:${media.fileName}`, media.textContent, 8000)
        }
      } else if (reusedCachedDoc) {
        modeLabel = reusedCachedDoc.kind === 'audio' ? 'Voice Note (Sesi Aktif)' : `Dokumen • ${reusedCachedDoc.fileName}`
        userContent = {
          role: 'user',
          content:
            `${query}\n\n` +
            `Konteks ${reusedCachedDoc.kind === 'audio' ? 'Transkrip Voice Note' : `File ${reusedCachedDoc.fileName}`} dari sesi aktif:\n` +
            wrapUntrustedContent(reusedCachedDoc.fileName, reusedCachedDoc.textContent, 8000)
        }
      } else {
        userContent = { role: 'user', content: effectiveQuery }
      }
      messages.push(userContent)

      if (wantRichHtml) {
        messages.push({
          role: 'system',
          content:
            'ATURAN KARTU INTERAKTIF WHATSAPP WEBVIEW: Gabungkan seluruh HTML, CSS (<style>), dan JavaScript (<script>) ' +
            'menjadi SATU blok ```html lengkap dan self-contained (tanpa link/script CDN eksternal). ' +
            'Wajib pakai <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">, ' +
            'tombol sentuh/tap di layar (jangan hanya kontrol keyboard), dan jangan pakai alert(), confirm(), atau prompt().'
        })
      }

      const codeMode = Boolean(query && (media?.kind !== 'image' && media?.kind !== 'frames') && (isCodeRequest(query) || wantRichHtml))
      const canUseToolAgent =
        !codeMode &&
        !wantRichHtml &&
        !file &&
        media?.kind !== 'image' && media?.kind !== 'frames'

      let result = null
      let toolsUsed = []

      if (canUseToolAgent) {
        try {
          result = await runToolAgent({ ctx, messages, orcaCfg: aiCfg, maxTokens: 2000 })
          toolsUsed = result.toolsUsed || []
          if (toolsUsed.length && media?.kind !== 'audio' && media?.kind !== 'textdoc') {
            modeLabel = 'Agent Mode'
          }
        } catch (agentErr) {
          // Jangan telan diam-diam: catat alasannya supaya bisa didiagnosa
          logger.warn({ err: String(agentErr?.message || agentErr).slice(0, 300) }, 'AI tool agent gagal, fallback ke chat biasa')
          result = null
        }
      }

      if (!result) {
        result = await orca.chat(messages, {
          model: (media?.kind === 'image' || media?.kind === 'frames') ? ORCA_CONFIG.visionModel : undefined,
          enable_reasoning: !codeMode,
          max_tokens: codeMode ? 8192 : 2000,
          autoContinue: codeMode,
          maxContinuations: 1
        })
      }

      if (!result.text || !result.text.trim()) {
        result = await orca.chat(messages, { enable_reasoning: false, max_tokens: 4096 })
      }

      if (!result.text || !result.text.trim()) {
        await ctx.react('❎')
        return ctx.reply('⚠️ Provider AI mengembalikan respons kosong. Coba ulang sekali lagi ya, Kak 🙏')
      }

      const rawReply = String(result.text || '')
      const cleanedReply = /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(rawReply)
        ? rawReply
        : cleanAndroidMarkup(rawReply)
      const safeReplyText = redactSecrets(cleanedReply)
      if (!safeReplyText.trim()) {
        await ctx.react('❎')
        return ctx.reply('⚠️ Provider AI mengembalikan respons kosong. Coba ulang sekali lagi ya, Kak 🙏')
      }
      const memUserLabel =
        (quotedText && query ? `[Reply: ${quotedText.slice(0, 140)}] ${query}` : query) ||
        (media?.kind === 'audio'
          ? `[VN: ${audioTranscript.slice(0, 120)}]`
          : media?.kind === 'textdoc'
            ? `[Dokumen: ${media.fileName}]`
            : quotedText
              ? `[Reply: ${quotedText.slice(0, 140)}]`
              : '[user mengirim gambar]')
      saveSessionTurn(memKey, {
        userContent: memUserLabel,
        assistantText: safeReplyText,
        doc: activeDocToCache,
        isDocTurn: Boolean(activeDocToCache || reusedCachedDoc)
      })

      const submessages = [
        subText(
          `🤖 *${config.botName.toUpperCase()} AI* — _${modeLabel}${result.provider ? ` • ${result.provider}` : ''}_` +
            (file ? '\n📎 File Protocol aktif' : '') +
            (toolsUsed.length ? `\n🛠️ Tools: ${toolsUsed.join(', ')}` : '') +
            (toolContext.length && !file ? '\n🌐 Live context aktif' : '')
        )
      ]

      if (media?.kind === 'audio' && audioTranscript) {
        const preview = audioTranscript.length > 260 ? audioTranscript.slice(0, 260) + '…' : audioTranscript
        submessages.push(subText(`🎙️ *Transkrip:* _"${preview}"_`))
      }

      const parsedParts = extractPartsWithHtmlFallback(safeReplyText)
      const pendingDocs = []
      const splitBatches = []
      const htmlCandidates = []
      let contentCount = 0

      for (const part of parsedParts) {
        if (part.type === 'text') {
          for (const c of chunkText(part.text.trim(), MAX_TEXT).slice(0, 6)) {
            submessages.push(subText(c))
            contentCount++
          }
        } else if (part.type === 'table') {
          submessages.push(subTable(part.rows))
          contentCount++
        } else if (part.type === 'code') {
          const isHtmlDoc = isFullHtmlDocument(part.lang, part.code)
          if (isHtmlDoc) htmlCandidates.push(part.code)

          const shouldAttachDoc =
            deliveryMode === 'file' || part.code.length > VIEW_CODE_LIMIT || isHtmlDoc
          const fileName = deriveCodeFileName(part.code, part.lang, query, pendingDocs.length)

          if (deliveryMode === 'split' && part.code.length > VIEW_CODE_LIMIT) {
            const chunks = splitCodeChunks(part.code, SPLIT_CHUNK_LIMIT).slice(0, 5)
            chunks.forEach((chunk, idx) => {
              splitBatches.push([
                subText(`📄 *${fileName}* — _Part ${idx + 1}/${chunks.length}_`),
                subCode(chunk, part.lang || 'txt')
              ])
            })
            if (part.code.length > SPLIT_CHUNK_LIMIT * 5) {
              pendingDocs.push({ code: part.code, lang: part.lang, fileName })
            }
          } else if (shouldAttachDoc) {
            pendingDocs.push({ code: part.code, lang: part.lang, fileName })
            if (deliveryMode !== 'file') {
              submessages.push(
                buildPreviewCodeSub(part.code, part.lang || 'txt')
              )
            }
          } else {
            submessages.push(subCode(part.code, part.lang || 'txt'))
          }
          contentCount++
        }
      }

      if (contentCount === 0) {
        for (const c of chunkText(safeReplyText.trim(), MAX_TEXT).slice(0, 6)) {
          submessages.push(subText(c))
        }
      }

      if (file) {
        submessages.push(subText(`📄 *Isi File:* \`${file.name}\``))
        if (file.code.length > VIEW_CODE_LIMIT) {
          submessages.push(buildPreviewCodeSub(file.code, file.ext))
          pendingDocs.push({ code: file.code, lang: file.ext, fileName: file.name })
        } else {
          submessages.push(subCode(file.code, file.ext))
        }
        submessages.push(subTable(buildFileSummaryRows(file), 'Ringkasan File'))
      }

      if (pendingDocs.length > 0 && result.finishReason === 'length') {
        submessages.push(subText('⚠️ _Catatan: Output kode sangat panjang; sebagian akhir mungkin terhenti di batas token provider._'))
      }

      submessages.push(subText(footer()))

      if (!(deliveryMode === 'file' && submessages.length <= 2 && pendingDocs.length > 0)) {
        await sendSubRich(ctx, submessages)
      }

      for (const batch of splitBatches) {
        await sendSubRich(ctx, batch)
      }

      for (const doc of pendingDocs) {
        const lines = doc.code.split('\n').length
        const kb = (doc.code.length / 1024).toFixed(1)
        await sendCodeDocument(ctx, {
          code: doc.code,
          fileName: doc.fileName,
          extOrLang: doc.lang,
          caption: `📦 *${doc.fileName}*\n• ${lines} baris | ${kb} KB\n✅ File utuh tanpa terpotong.`
        })
      }

      if (wantRichHtml) {
        const bundledHtml = buildSelfContainedHtml(parsedParts)
        const htmlPayload = bundledHtml || htmlCandidates.sort((a, b) => b.length - a.length)[0]
        if (htmlPayload) {
          try {
            await sendRichHtml(ctx, htmlPayload, { withVerification: false, withEdit: false })
          } catch (richErr) {
            console.warn('[AI] sendRichHtml gagal (file .html tetap terkirim):', richErr.message)
          }
        }
      }

      await ctx.react('✨')
    } catch (e) {
      const msg = String(e.message || e)

      if (msg.includes('PROVIDER_BUSY')) {
        try {
          if (searchRaw) {
            const fmt = formatSearch(searchRaw)
            if (fmt) {
              await sendSubRich(ctx, [
                subText(
                  `🔎 *${config.botName.toUpperCase()} AI* — _Mode Darurat_\nProvider AI sedang sibuk, berikut hasil pencarian langsung:\n\n${fmt}`
                ),
                subText(footer())
              ])
              await ctx.react('🔎')
              return
            }
          }

          if (pageRaw) {
            const subs = [
              subText(
                `🌐 *${config.botName.toUpperCase()} AI* — _Mode Darurat_\nProvider AI sedang sibuk, berikut konten halaman langsung:`
              )
            ]
            for (const c of chunkText(pageRaw, MAX_TEXT).slice(0, 3)) subs.push(subText(c))
            subs.push(subText(footer()))
            await sendSubRich(ctx, subs)
            await ctx.react('🌐')
            return
          }
        } catch {}

        await ctx.react('❎')
        return ctx.reply('⚠️ Provider AI sedang padat. Coba ulang beberapa detik lagi ya, Kak. 🙏')
      }

      await ctx.react('❎')
      ctx.reply('*Maaf Error:* ' + redactSecrets(msg).slice(0, 300))
    }
  }
}
