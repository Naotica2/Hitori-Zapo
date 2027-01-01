/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * gacha.js — Engine gacha kartu Pokémon TCG + koleksi + jual NPC + dust + market.
 *
 * Wallet (gold) tetap di users.sqlite lewat core/database.js.
 * Data kartu, pity, dan statistik di session/gacha.sqlite.
 */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { getBalance, addReward, spendGold } from './database.js'
import { getCardDetail, fetchPool } from '../scraper/TCGDEX.js'
import { TIERS, pickVariant, npcPrice, VARIANT_MULT } from '../src/gacha/rarity.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const packsConfig = JSON.parse(readFileSync(join(__dirname, '../src/gacha/packs.json'), 'utf8'))

const sessionDir = './session'
if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true })

const db = new Database(`${sessionDir}/gacha.sqlite`)
db.pragma('journal_mode = WAL')

db.exec(`
  CREATE TABLE IF NOT EXISTS gacha_inventory (
    jid TEXT NOT NULL,
    card_id TEXT NOT NULL,
    variant TEXT NOT NULL DEFAULT 'normal',
    amount INTEGER NOT NULL DEFAULT 1,
    locked INTEGER NOT NULL DEFAULT 0,
    tier TEXT,
    first_obtained_at INTEGER,
    PRIMARY KEY (jid, card_id, variant)
  );

  CREATE TABLE IF NOT EXISTS gacha_pulls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jid TEXT, pack_id TEXT, card_id TEXT, variant TEXT, tier TEXT, pulled_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS gacha_pity (
    jid TEXT PRIMARY KEY,
    pulls_since_epic INTEGER NOT NULL DEFAULT 0,
    pulls_since_legendary INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS gacha_daily (
    jid TEXT PRIMARY KEY, last_claim INTEGER, streak INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS gacha_dust (
    jid TEXT PRIMARY KEY, amount INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS gacha_market (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seller TEXT NOT NULL, card_id TEXT NOT NULL, variant TEXT NOT NULL DEFAULT 'normal',
    price INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER, sold_at INTEGER, buyer TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_market_status ON gacha_market(status);
  CREATE INDEX IF NOT EXISTS idx_market_seller ON gacha_market(seller, status);
  CREATE INDEX IF NOT EXISTS idx_inv_jid ON gacha_inventory(jid);

  CREATE TABLE IF NOT EXISTS gacha_auctions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seller TEXT NOT NULL, card_id TEXT NOT NULL, variant TEXT NOT NULL DEFAULT 'normal',
    start_price INTEGER NOT NULL, current_bid INTEGER NOT NULL DEFAULT 0,
    current_bidder TEXT, ends_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS gacha_auction_bids (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER NOT NULL, bidder TEXT NOT NULL, amount INTEGER NOT NULL,
    created_at INTEGER, refunded INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS gacha_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_jid TEXT NOT NULL, to_jid TEXT NOT NULL,
    offer_card TEXT, offer_variant TEXT, offer_gold INTEGER NOT NULL DEFAULT 0,
    request_card TEXT, request_variant TEXT, request_gold INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER, expires_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS gacha_achievements (
    jid TEXT NOT NULL, achievement_id TEXT NOT NULL, unlocked_at INTEGER,
    PRIMARY KEY (jid, achievement_id)
  );

  CREATE TABLE IF NOT EXISTS gacha_gifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_jid TEXT NOT NULL, to_jid TEXT NOT NULL, card_id TEXT NOT NULL, created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS gacha_flags (
    jid TEXT NOT NULL, flag TEXT NOT NULL, created_at INTEGER,
    PRIMARY KEY (jid, flag)
  );
`)

const PACKS = packsConfig.packs
const ODDS = packsConfig.odds
const PITY_EPIC = 10
const PITY_LEGENDARY = 50
const DAILY_COOLDOWN_MS = 24 * 60 * 60 * 1000
const MARKET_FEE = 0.05
const MAX_LISTINGS = 5
const MAX_LISTING_MULT = 5
const MAX_DUST_PER_CALL = 20

/** Modal awal supaya pemain baru bisa langsung coba buka pack. */
const STARTER_GOLD = 500
const STARTER_GOLD_KEY = 'gacha_starter_granted'

/* ---------------- pack & odds ---------------- */

export function listPacks() {
  return PACKS
}

export function getPack(id) {
  const q = String(id ?? '').trim().toLowerCase()
  return PACKS.find((p) => p.id === q || p.name.toLowerCase() === q) ?? null
}

/** Roll satu tier berdasarkan tabel odds pack. */
function rollTier(odds) {
  const rand = Math.random()
  let acc = 0
  for (const [tier, chance] of Object.entries(odds ?? ODDS.basic)) {
    acc += chance
    if (rand <= acc) return tier
  }
  return 'common'
}

function loadPity(jid) {
  return db.prepare('SELECT * FROM gacha_pity WHERE jid = ?').get(jid)
    ?? { jid, pulls_since_epic: 0, pulls_since_legendary: 0 }
}

function savePity(jid, epic, legendary) {
  db.prepare(`
    INSERT INTO gacha_pity (jid, pulls_since_epic, pulls_since_legendary) VALUES (?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET pulls_since_epic = ?, pulls_since_legendary = ?
  `).run(jid, epic, legendary, epic, legendary)
}

/* ---------------- pull ---------------- */

async function pickCandidate(tier) {
  const pool = await fetchPool(tier)
  if (!pool.length) return null
  return pool[Math.floor(Math.random() * pool.length)]
}

/**
 * Buka satu pack. Kartu dikembalikan beserta URL gambar asli;
 * pemanggil yang mengunduh & mengirim ke WhatsApp.
 */
export async function openPack(jid, packId) {
  const pack = getPack(packId)
  if (!pack) return { error: 'pack_not_found', packs: PACKS }

  const bal = getBalance(jid)
  if (bal.gold < pack.price) {
    return { error: 'insufficient_gold', needed: pack.price, have: bal.gold }
  }
  const after = spendGold(jid, pack.price)
  if (!after) return { error: 'insufficient_gold', needed: pack.price, have: bal.gold }

  const pity = loadPity(jid)
  let epicStreak = pity.pulls_since_epic
  let legStreak = pity.pulls_since_legendary

  const results = []
  for (let i = 0; i < pack.pulls; i += 1) {
    let tier = rollTier(ODDS[pack.odds])

    // Pity: jaminan epic/legendary setelah sekian pull kering.
    if (legStreak + 1 >= PITY_LEGENDARY) tier = 'legendary'
    else if (epicStreak + 1 >= PITY_EPIC && tier !== 'legendary') tier = 'epic'

    // Garansi minimal untuk bundle (hanya kalau belum dapat tier bagus).
    if (pack.guaranteed && i === pack.pulls - 1) {
      if (tier === 'common' || tier === 'uncommon') tier = pack.guaranteed
    }

    let candidate = await pickCandidate(tier)
    if (!candidate) candidate = await pickCandidate('rare') // pool tier kosong → fallback
    if (!candidate) return { error: 'pool_empty', charged: true, gold: after.gold }

    const detail = await getCardDetail(candidate.id)
    const variant = pickVariant(detail?.variants)
    const value = Math.round((TIERS[tier]?.value ?? 50) * (VARIANT_MULT[variant] ?? 1))

    results.push({
      id: candidate.id,
      name: detail?.name || candidate.name,
      image: candidate.image,
      tier,
      variant,
      value,
      hp: detail?.hp ?? null,
      types: detail?.types ?? [],
      set: detail?.set ?? null,
      market: detail?.market ?? null
    })

    epicStreak = ['epic', 'legendary'].includes(tier) ? 0 : epicStreak + 1
    legStreak = tier === 'legendary' ? 0 : legStreak + 1
  }

  savePity(jid, epicStreak, legStreak)
  for (const card of results) {
    addCard(jid, card.id, card.variant, 1, card.tier)
    db.prepare(
      'INSERT INTO gacha_pulls (jid, pack_id, card_id, variant, tier, pulled_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(jid, pack.id, card.id, card.variant, card.tier, Date.now())
  }

  const achievements = checkAchievements(jid)

  return { success: true, pack, cards: results, gold: after.gold, spent: pack.price, achievements }
}
/* ---------------- inventory ---------------- */

export function addCard(jid, cardId, variant = 'normal', amount = 1, tier = null) {
  db.prepare(`
    INSERT INTO gacha_inventory (jid, card_id, variant, amount, locked, tier, first_obtained_at)
    VALUES (?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(jid, card_id, variant) DO UPDATE SET amount = amount + ?
  `).run(jid, cardId, variant, amount, tier, Date.now(), amount)
}

export function removeCard(jid, cardId, variant = 'normal', amount = 1) {
  const row = db.prepare(
    'SELECT amount, locked FROM gacha_inventory WHERE jid = ? AND card_id = ? AND variant = ?'
  ).get(jid, cardId, variant)
  if (!row || row.locked || row.amount < amount) return false

  if (row.amount === amount) {
    db.prepare('DELETE FROM gacha_inventory WHERE jid = ? AND card_id = ? AND variant = ?')
      .run(jid, cardId, variant)
  } else {
    db.prepare('UPDATE gacha_inventory SET amount = amount - ? WHERE jid = ? AND card_id = ? AND variant = ?')
      .run(amount, jid, cardId, variant)
  }
  return true
}

export function setLocked(jid, cardId, variant, locked) {
  db.prepare('UPDATE gacha_inventory SET locked = ? WHERE jid = ? AND card_id = ? AND variant = ?')
    .run(locked ? 1 : 0, jid, cardId, variant)
}

export function getCollection(jid) {
  return db.prepare('SELECT * FROM gacha_inventory WHERE jid = ? AND amount > 0').all(jid)
}

export function getCardEntry(jid, cardId, variant = 'normal') {
  return db.prepare(
    'SELECT * FROM gacha_inventory WHERE jid = ? AND card_id = ? AND variant = ?'
  ).get(jid, cardId, variant)
}

/** Cari kartu user berdasarkan card_id saja (varian apa pun). */
export function findCard(jid, cardId) {
  return db.prepare('SELECT * FROM gacha_inventory WHERE jid = ? AND card_id = ? AND amount > 0')
    .get(jid, cardId)
}

export function getStats(jid) {
  const total = db.prepare('SELECT COUNT(*) AS c FROM gacha_pulls WHERE jid = ?').get(jid).c
  const byTier = db.prepare(
    'SELECT tier, COUNT(*) AS c FROM gacha_pulls WHERE jid = ? GROUP BY tier'
  ).all(jid)
  const unique = db.prepare(
    'SELECT COUNT(DISTINCT card_id) AS c FROM gacha_inventory WHERE jid = ? AND amount > 0'
  ).get(jid).c
  return { totalPulls: total, byTier, uniqueCards: unique, dust: getDust(jid) }
}

/* ---------------- jual NPC ---------------- */

function entryValue(row) {
  return Math.round((TIERS[row?.tier ?? 'common']?.value ?? 50) * (VARIANT_MULT[row?.variant] ?? 1))
}

export function sellToNpc(jid, cardId, amount = 1) {
  const row = findCard(jid, cardId)
  if (!row) return { error: 'not_owned' }
  if (row.locked) return { error: 'locked' }
  if (amount > row.amount) return { error: 'insufficient', have: row.amount }

  const price = npcPrice(entryValue(row))
  if (!removeCard(jid, cardId, row.variant, amount)) return { error: 'insufficient', have: row.amount }
  const bal = addReward(jid, { gold: price * amount })

  return { success: true, cardId, variant: row.variant, amount, price, total: price * amount, gold: bal.gold }
}

/* ---------------- dust & daily ---------------- */

export function getDust(jid) {
  return db.prepare('SELECT amount FROM gacha_dust WHERE jid = ?').get(jid)?.amount ?? 0
}

/** Tukar duplikat jadi dust (nilai kartu / 10). */
export function dustCard(jid, cardId, amount = 1) {
  const row = findCard(jid, cardId)
  if (!row) return { error: 'not_owned' }
  if (row.locked) return { error: 'locked' }
  if (amount > row.amount) return { error: 'insufficient', have: row.amount }
  if (amount > MAX_DUST_PER_CALL) return { error: 'limit', max: MAX_DUST_PER_CALL }

  const gained = Math.max(1, Math.floor(entryValue(row) / 10)) * amount
  if (!removeCard(jid, cardId, row.variant, amount)) return { error: 'insufficient', have: row.amount }

  db.prepare(`
    INSERT INTO gacha_dust (jid, amount) VALUES (?, ?)
    ON CONFLICT(jid) DO UPDATE SET amount = amount + ?
  `).run(jid, gained, gained)

  return { success: true, cardId, amount, gained, dust: getDust(jid) }
}

export function claimDaily(jid) {
  const row = db.prepare('SELECT * FROM gacha_daily WHERE jid = ?').get(jid)
  const now = Date.now()
  if (row && now - row.last_claim < DAILY_COOLDOWN_MS) {
    return { error: 'cooldown', remainingMs: DAILY_COOLDOWN_MS - (now - row.last_claim), streak: row.streak }
  }

  const streak = row && now - row.last_claim < DAILY_COOLDOWN_MS * 2 ? row.streak + 1 : 1
  const reward = 300 + Math.min(streak, 7) * 100
  db.prepare(`
    INSERT INTO gacha_daily (jid, last_claim, streak) VALUES (?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET last_claim = ?, streak = ?
  `).run(jid, now, streak, now, streak)

  const bal = addReward(jid, { gold: reward })
  return { success: true, reward, streak, gold: bal.gold }
}

/**
 * Modal awal sekali per user. Dipanggil otomatis oleh `.gacha`
 * supaya pemain baru tidak mentok di gold 0.
 */
export function claimStarter(jid) {
  const claimed = db.prepare('SELECT 1 FROM gacha_flags WHERE jid = ? AND flag = ?')
    .get(jid, STARTER_GOLD_KEY)
  if (claimed) return { claimed: false }

  db.prepare('INSERT OR IGNORE INTO gacha_flags (jid, flag, created_at) VALUES (?, ?, ?)')
    .run(jid, STARTER_GOLD_KEY, Date.now())
  const bal = addReward(jid, { gold: STARTER_GOLD })
  return { claimed: true, amount: STARTER_GOLD, gold: bal.gold }
}

/* ---------------- market antar-pemain ---------------- */

export function listCard(jid, cardId, price) {
  const row = findCard(jid, cardId)
  if (!row) return { error: 'not_owned' }
  if (row.locked) return { error: 'locked' }

  const active = db.prepare(
    "SELECT COUNT(*) AS c FROM gacha_market WHERE seller = ? AND status = 'active'"
  ).get(jid).c
  if (active >= MAX_LISTINGS) return { error: 'too_many', max: MAX_LISTINGS }

  const value = entryValue(row)
  const maxPrice = value * MAX_LISTING_MULT
  const p = Math.floor(Number(price))
  if (!Number.isFinite(p) || p < 1) return { error: 'bad_price' }
  if (p > maxPrice) return { error: 'price_cap', max: maxPrice, value }

  setLocked(jid, cardId, row.variant, true)
  const res = db.prepare(
    'INSERT INTO gacha_market (seller, card_id, variant, price, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(jid, cardId, row.variant, p, 'active', Date.now())

  return { success: true, listingId: Number(res.lastInsertRowid), price: p, maxPrice, value }
}

export function cancelListing(jid, listingId) {
  const row = db.prepare('SELECT * FROM gacha_market WHERE id = ?').get(listingId)
  if (!row) return { error: 'not_found' }
  if (row.seller !== jid) return { error: 'not_owner' }
  if (row.status !== 'active') return { error: 'not_active', status: row.status }

  db.prepare("UPDATE gacha_market SET status = 'cancelled' WHERE id = ?").run(listingId)
  setLocked(jid, row.card_id, row.variant, false)
  return { success: true }
}

export function getListings({ cardId = null, limit = 20 } = {}) {
  if (cardId) {
    return db.prepare(
      "SELECT * FROM gacha_market WHERE status = 'active' AND card_id = ? ORDER BY price ASC LIMIT ?"
    ).all(cardId, limit)
  }
  return db.prepare(
    "SELECT * FROM gacha_market WHERE status = 'active' ORDER BY id DESC LIMIT ?"
  ).all(limit)
}

export function getMyListings(jid) {
  return db.prepare(
    "SELECT * FROM gacha_market WHERE seller = ? AND status = 'active' ORDER BY id DESC"
  ).all(jid)
}

export function getListing(id) {
  return db.prepare('SELECT * FROM gacha_market WHERE id = ?').get(id)
}

/**
 * Beli listing. Kartu pindah ke pembeli, gold ke penjual (dipotong fee 5%).
 * Status di-claim dulu supaya dua pembeli tidak bisa membeli listing yang sama.
 */
export function buyListing(buyerJid, listingId) {
  const row = getListing(listingId)
  if (!row) return { error: 'not_found' }
  if (row.status !== 'active') return { error: 'not_active', status: row.status }
  if (row.seller === buyerJid) return { error: 'self_buy' }

  const bal = getBalance(buyerJid)
  if (bal.gold < row.price) return { error: 'insufficient_gold', needed: row.price, have: bal.gold }

  const claimed = db.prepare(
    "UPDATE gacha_market SET status = 'sold', buyer = ?, sold_at = ? WHERE id = ? AND status = 'active'"
  ).run(buyerJid, Date.now(), listingId)
  if (!claimed.changes) return { error: 'not_active', status: 'sold' }

  const paid = spendGold(buyerJid, row.price)
  if (!paid) {
    db.prepare("UPDATE gacha_market SET status = 'active', buyer = NULL, sold_at = NULL WHERE id = ?")
      .run(listingId)
    return { error: 'insufficient_gold', needed: row.price, have: bal.gold }
  }

  const fee = Math.floor(row.price * MARKET_FEE)
  addReward(row.seller, { gold: row.price - fee })

  // Kartu keluar dari penjual lalu masuk ke pembeli (tier ikut dipindah).
  const sellerEntry = getCardEntry(row.seller, row.card_id, row.variant)
  db.prepare('DELETE FROM gacha_inventory WHERE jid = ? AND card_id = ? AND variant = ?')
    .run(row.seller, row.card_id, row.variant)
  addCard(buyerJid, row.card_id, row.variant, 1, sellerEntry?.tier ?? null)

  return {
    success: true, cardId: row.card_id, variant: row.variant,
    price: row.price, fee, sellerGain: row.price - fee, gold: paid.gold
  }
}

/* ---------------- lelang ---------------- */

const MIN_AUCTION_MS = 60_000

export function startAuction(jid, cardId, startPrice, durationMs) {
  const row = findCard(jid, cardId)
  if (!row) return { error: 'not_owned' }
  if (row.locked) return { error: 'locked' }

  const active = db.prepare(
    "SELECT COUNT(*) AS c FROM gacha_auctions WHERE seller = ? AND status = 'active'"
  ).get(jid).c
  if (active >= MAX_LISTINGS) return { error: 'too_many', max: MAX_LISTINGS }

  const price = Math.floor(Number(startPrice))
  if (!Number.isFinite(price) || price < 1) return { error: 'bad_price' }
  const maxPrice = entryValue(row) * MAX_LISTING_MULT
  if (price > maxPrice) return { error: 'price_cap', max: maxPrice }

  const dur = Math.max(MIN_AUCTION_MS, Math.floor(Number(durationMs) || 3_600_000))
  setLocked(jid, cardId, row.variant, true)
  const res = db.prepare(`
    INSERT INTO gacha_auctions (seller, card_id, variant, start_price, current_bid, ends_at, status, created_at)
    VALUES (?, ?, ?, ?, 0, ?, 'active', ?)
  `).run(jid, cardId, row.variant, price, Date.now() + dur, Date.now())

  return { success: true, auctionId: Number(res.lastInsertRowid), startPrice: price, endsAt: Date.now() + dur }
}

export function getAuction(id) {
  return db.prepare('SELECT * FROM gacha_auctions WHERE id = ?').get(id)
}

export function getActiveAuctions(limit = 10) {
  return db.prepare(
    "SELECT * FROM gacha_auctions WHERE status = 'active' ORDER BY ends_at ASC LIMIT ?"
  ).all(limit)
}

export function placeBid(bidderJid, auctionId, amount) {
  const auc = getAuction(auctionId)
  if (!auc) return { error: 'not_found' }
  if (auc.status !== 'active') return { error: 'not_active', status: auc.status }
  if (auc.ends_at <= Date.now()) return { error: 'ended' }
  if (auc.seller === bidderJid) return { error: 'self_bid' }

  const value = Math.floor(Number(amount))
  const floor = Math.max(auc.start_price, (auc.current_bid || 0) + 1)
  if (!Number.isFinite(value) || value < floor) return { error: 'too_low', min: floor }

  const bal = getBalance(bidderJid)
  if (bal.gold < value) return { error: 'insufficient_gold', needed: value, have: bal.gold }

  // Tahan gold bidder: potong sekarang, refund kalau kalah.
  const paid = spendGold(bidderJid, value)
  if (!paid) return { error: 'insufficient_gold', needed: value, have: bal.gold }

  if (auc.current_bidder) {
    addReward(auc.current_bidder, { gold: auc.current_bid })
    db.prepare('UPDATE gacha_auction_bids SET refunded = 1 WHERE auction_id = ? AND bidder = ? AND refunded = 0')
      .run(auctionId, auc.current_bidder)
  }

  db.prepare('UPDATE gacha_auctions SET current_bid = ?, current_bidder = ? WHERE id = ?')
    .run(value, bidderJid, auctionId)
  db.prepare(
    'INSERT INTO gacha_auction_bids (auction_id, bidder, amount, created_at) VALUES (?, ?, ?, ?)'
  ).run(auctionId, bidderJid, value, Date.now())

  return { success: true, auctionId, amount: value, gold: paid.gold, previousBidder: auc.current_bidder ?? null }
}

/** Tutup satu lelang: kirim kartu ke pemenang, gold ke penjual. */
export function settleAuction(auctionId) {
  const auc = getAuction(auctionId)
  if (!auc) return { error: 'not_found' }
  if (auc.status !== 'active') return { error: 'not_active', status: auc.status }

  const claimed = db.prepare(
    "UPDATE gacha_auctions SET status = 'settled' WHERE id = ? AND status = 'active'"
  ).run(auctionId)
  if (!claimed.changes) return { error: 'not_active', status: 'settled' }

  const sellerEntry = getCardEntry(auc.seller, auc.card_id, auc.variant)
  db.prepare('DELETE FROM gacha_inventory WHERE jid = ? AND card_id = ? AND variant = ?')
    .run(auc.seller, auc.card_id, auc.variant)

  if (!auc.current_bidder) {
    // Tanpa penawar: kartu balik ke penjual.
    addCard(auc.seller, auc.card_id, auc.variant, 1, sellerEntry?.tier ?? null)
    return { success: true, auctionId, unsold: true, cardId: auc.card_id, seller: auc.seller }
  }

  const fee = Math.floor(auc.current_bid * MARKET_FEE)
  addReward(auc.seller, { gold: auc.current_bid - fee })
  addCard(auc.current_bidder, auc.card_id, auc.variant, 1, sellerEntry?.tier ?? null)

  return {
    success: true, auctionId, winner: auc.current_bidder, seller: auc.seller,
    price: auc.current_bid, fee, cardId: auc.card_id, variant: auc.variant
  }
}

export function cancelAuction(jid, auctionId) {
  const auc = getAuction(auctionId)
  if (!auc) return { error: 'not_found' }
  if (auc.seller !== jid) return { error: 'not_owner' }
  if (auc.status !== 'active') return { error: 'not_active', status: auc.status }
  if (auc.current_bidder) return { error: 'has_bid' }

  db.prepare("UPDATE gacha_auctions SET status = 'cancelled' WHERE id = ?").run(auctionId)
  setLocked(jid, auc.card_id, auc.variant, false)
  return { success: true }
}

/** Dipanggil watcher: tutup semua lelang yang sudah lewat waktu. */
export function settleExpiredAuctions() {
  const due = db.prepare(
    "SELECT id FROM gacha_auctions WHERE status = 'active' AND ends_at <= ?"
  ).all(Date.now())
  const settled = []
  for (const row of due) {
    const res = settleAuction(row.id)
    if (res.success) settled.push(res)
  }
  return settled
}

/* ---------------- trade langsung ---------------- */

const TRADE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Offer tukar kartu/gold. Kartu pengirim di-lock saat offer dibuat
 * supaya tidak dipakai di transaksi lain sebelum dijawab.
 */
export function offerTrade(fromJid, toJid, offer = {}, request = {}) {
  if (fromJid === toJid) return { error: 'self_trade' }
  if (!offer.cardId && !(offer.gold > 0)) return { error: 'empty_offer' }

  let offerRow = null
  if (offer.cardId) {
    offerRow = findCard(fromJid, offer.cardId)
    if (!offerRow) return { error: 'card_not_owned', cardId: offer.cardId }
    if (offerRow.locked) return { error: 'card_locked', cardId: offer.cardId }
  }
  if (offer.gold > 0 && getBalance(fromJid).gold < offer.gold) {
    return { error: 'insufficient_gold', needed: offer.gold, have: getBalance(fromJid).gold }
  }

  if (offerRow) setLocked(fromJid, offer.cardId, offerRow.variant, true)

  const res = db.prepare(`
    INSERT INTO gacha_trades
      (from_jid, to_jid, offer_card, offer_variant, offer_gold, request_card, request_gold, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(
    fromJid, toJid,
    offer.cardId ?? null, offerRow?.variant ?? null, Math.max(0, offer.gold ?? 0),
    request.cardId ?? null, Math.max(0, request.gold ?? 0),
    Date.now(), Date.now() + TRADE_TTL_MS
  )

  return { success: true, tradeId: Number(res.lastInsertRowid), expiresAt: Date.now() + TRADE_TTL_MS }
}

export function getTrade(id) {
  return db.prepare('SELECT * FROM gacha_trades WHERE id = ?').get(id)
}

export function getPendingTradesFor(jid) {
  return db.prepare(
    "SELECT * FROM gacha_trades WHERE to_jid = ? AND status = 'pending' ORDER BY id DESC"
  ).all(jid)
}

function unlockTradeCard(trade) {
  if (!trade.offer_card) return
  setLocked(trade.from_jid, trade.offer_card, trade.offer_variant ?? 'normal', false)
}

export function acceptTrade(jid, tradeId) {
  const trade = getTrade(tradeId)
  if (!trade) return { error: 'not_found' }
  if (trade.to_jid !== jid) return { error: 'not_target' }
  if (trade.status !== 'pending') return { error: 'not_active', status: trade.status }
  if (trade.expires_at <= Date.now()) {
    db.prepare("UPDATE gacha_trades SET status = 'expired' WHERE id = ?").run(tradeId)
    unlockTradeCard(trade)
    return { error: 'expired' }
  }

  let offerRow = null
  if (trade.offer_card) {
    offerRow = getCardEntry(trade.from_jid, trade.offer_card, trade.offer_variant ?? 'normal')
    if (!offerRow) {
      db.prepare("UPDATE gacha_trades SET status = 'cancelled' WHERE id = ?").run(tradeId)
      return { error: 'card_gone' }
    }
  }

  // Gold kedua sisi dipotong dulu; gagal → kembalikan yang sudah terlanjur.
  let fromBal = null
  if (trade.offer_gold > 0) {
    fromBal = spendGold(trade.from_jid, trade.offer_gold)
    if (!fromBal) return { error: 'offerer_gold_gone' }
  }
  if (trade.request_gold > 0) {
    const toBal = spendGold(jid, trade.request_gold)
    if (!toBal) {
      if (fromBal) addReward(trade.from_jid, { gold: trade.offer_gold })
      return { error: 'insufficient_gold', needed: trade.request_gold, have: getBalance(jid).gold }
    }
  }

  if (offerRow) {
    db.prepare('DELETE FROM gacha_inventory WHERE jid = ? AND card_id = ? AND variant = ?')
      .run(trade.from_jid, trade.offer_card, trade.offer_variant ?? 'normal')
    addCard(jid, trade.offer_card, trade.offer_variant ?? 'normal', 1, offerRow.tier ?? null)
  }

  if (trade.offer_gold > 0) addReward(jid, { gold: trade.offer_gold })
  if (trade.request_gold > 0) addReward(trade.from_jid, { gold: trade.request_gold })

  db.prepare("UPDATE gacha_trades SET status = 'accepted' WHERE id = ?").run(tradeId)
  return {
    success: true, tradeId,
    cardId: trade.offer_card, variant: trade.offer_variant,
    offerGold: trade.offer_gold, requestGold: trade.request_gold
  }
}

export function declineTrade(jid, tradeId) {
  const trade = getTrade(tradeId)
  if (!trade) return { error: 'not_found' }
  if (trade.to_jid !== jid && trade.from_jid !== jid) return { error: 'not_target' }
  if (trade.status !== 'pending') return { error: 'not_active', status: trade.status }

  db.prepare("UPDATE gacha_trades SET status = 'declined' WHERE id = ?").run(tradeId)
  unlockTradeCard(trade)
  return { success: true }
}

/* ---------------- hadiah ---------------- */

const GIFT_LIMIT_PER_DAY = 3

export function giftCard(fromJid, toJid, cardId) {
  if (fromJid === toJid) return { error: 'self_gift' }

  const todayStart = new Date().setHours(0, 0, 0, 0)
  const sentToday = db.prepare(
    'SELECT COUNT(*) AS c FROM gacha_gifts WHERE from_jid = ? AND created_at >= ?'
  ).get(fromJid, todayStart).c
  if (sentToday >= GIFT_LIMIT_PER_DAY) return { error: 'daily_limit', max: GIFT_LIMIT_PER_DAY }

  const row = findCard(fromJid, cardId)
  if (!row) return { error: 'not_owned' }
  if (row.locked) return { error: 'locked' }

  db.prepare('DELETE FROM gacha_inventory WHERE jid = ? AND card_id = ? AND variant = ?')
    .run(fromJid, cardId, row.variant)
  addCard(toJid, cardId, row.variant, 1, row.tier ?? null)
  db.prepare(
    'INSERT INTO gacha_gifts (from_jid, to_jid, card_id, created_at) VALUES (?, ?, ?, ?)'
  ).run(fromJid, toJid, cardId, Date.now())

  return { success: true, cardId, variant: row.variant, remaining: GIFT_LIMIT_PER_DAY - sentToday - 1 }
}

/* ---------------- achievement ---------------- */

export const ACHIEVEMENTS = [
  { id: 'first_pull', label: 'Langkah Pertama', desc: 'Buka pack pertama', gold: 100,
    test: (s) => s.totalPulls >= 1 },
  { id: 'pull25', label: 'Pemburu Kartu', desc: '25 kartu pull', gold: 300,
    test: (s) => s.totalPulls >= 25 },
  { id: 'pull100', label: 'Kolektor Serius', desc: '100 kartu pull', gold: 1000,
    test: (s) => s.totalPulls >= 100 },
  { id: 'unique10', label: 'Album Tumbuh', desc: '10 kartu unik', gold: 250,
    test: (s) => s.uniqueCards >= 10 },
  { id: 'unique50', label: 'Arsip Hidup', desc: '50 kartu unik', gold: 1500,
    test: (s) => s.uniqueCards >= 50 },
  { id: 'first_epic', label: 'Sentuhan Ungu', desc: 'Dapat 1 epic/legendary', gold: 200,
    test: (s) => (s.tierCounts.epic ?? 0) + (s.tierCounts.legendary ?? 0) >= 1 },
  { id: 'first_legend', label: 'Mitos di Tangan', desc: 'Dapat 1 legendary', gold: 800,
    test: (s) => (s.tierCounts.legendary ?? 0) >= 1 },
  { id: 'trader', label: 'Pembeli Cerdas', desc: 'Beli 1 kartu di market', gold: 150,
    test: (s) => s.bought >= 1 },
  { id: 'seller', label: 'Pedagang', desc: 'Jual 1 kartu ke player', gold: 150,
    test: (s) => s.sold >= 1 }
]

export function getAchievements(jid) {
  const unlocked = db.prepare(
    'SELECT achievement_id, unlocked_at FROM gacha_achievements WHERE jid = ?'
  ).all(jid)
  const map = new Map(unlocked.map((r) => [r.achievement_id, r.unlocked_at]))
  return ACHIEVEMENTS.map((a) => ({ ...a, unlockedAt: map.get(a.id) ?? null }))
}

/** Evaluasi & buka achievement baru. Return daftar yang baru terbuka. */
export function checkAchievements(jid) {
  const stats = getStats(jid)
  const tierCounts = {}
  for (const t of stats.byTier) tierCounts[t.tier] = t.c

  const bought = db.prepare(
    "SELECT COUNT(*) AS c FROM gacha_market WHERE buyer = ? AND status = 'sold'"
  ).get(jid).c
  const sold = db.prepare(
    "SELECT COUNT(*) AS c FROM gacha_market WHERE seller = ? AND status = 'sold'"
  ).get(jid).c

  const snap = { ...stats, tierCounts, bought, sold }
  const owned = new Set(
    db.prepare('SELECT achievement_id FROM gacha_achievements WHERE jid = ?')
      .all(jid).map((r) => r.achievement_id)
  )

  const newly = []
  for (const ach of ACHIEVEMENTS) {
    if (owned.has(ach.id)) continue
    if (!ach.test(snap)) continue
    db.prepare(
      'INSERT OR IGNORE INTO gacha_achievements (jid, achievement_id, unlocked_at) VALUES (?, ?, ?)'
    ).run(jid, ach.id, Date.now())
    addReward(jid, { gold: ach.gold })
    newly.push(ach)
  }
  return newly
}
