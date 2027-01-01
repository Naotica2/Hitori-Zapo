/**
 * © Hitori-MD — WhatsApp Bot on Zapo-JS
 * gacha.check.js — Self-check logika gacha (tanpa framework, tanpa jaringan).
 *
 * Jalankan: node src/gacha/gacha.check.js
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'

const { getBalance, addReward } = await import('../../core/database.js')
const gacha = await import('../../core/gacha.js')
const { TIERS, tierOf, pickVariant, npcPrice, VARIANT_MULT } = await import('./rarity.js')
const packs = JSON.parse(readFileSync(new URL('./packs.json', import.meta.url), 'utf8'))

const SELLER = 'check-seller@s.whatsapp.net'
const BUYER = 'check-buyer@s.whatsapp.net'
const POOR = 'check-poor@s.whatsapp.net'
const ALL_JIDS = [
  SELLER, BUYER, POOR,
  'check-bidder@s.whatsapp.net', 'check-loser@s.whatsapp.net',
  'check-fresh@s.whatsapp.net'
]
const db = new Database('./session/gacha.sqlite')
const userDb = new Database('./session/users.sqlite')

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL  ${name}\n      ${err.message}`)
  }
}

/* ---------- logika murni ---------- */

check('odds tiap pack berjumlah 1', () => {
  for (const [id, odds] of Object.entries(packs.odds)) {
    const sum = Object.values(odds).reduce((a, b) => a + b, 0)
    assert.ok(Math.abs(sum - 1) < 1e-9, `odds ${id} = ${sum}`)
  }
})

check('rarity TCGdex dipetakan ke tier', () => {
  assert.equal(tierOf('Common'), 'common')
  assert.equal(tierOf('Uncommon'), 'uncommon')
  assert.equal(tierOf('Rare'), 'rare')
  assert.equal(tierOf('Double Rare'), 'epic')
  assert.equal(tierOf('Ultra Rare'), 'legendary')
  assert.equal(tierOf('Special Illustration Rare'), 'legendary')
  assert.equal(tierOf('Bogus Rarity'), null)
})

check('varian menaikkan nilai kartu', () => {
  assert.equal(pickVariant({ holo: true, reverse: true }), 'holo')
  assert.equal(pickVariant({ reverse: true }), 'reverse')
  assert.equal(pickVariant(null), 'normal')
  assert.equal(VARIANT_MULT.holo, 2)
})

check('harga NPC = 60% nilai', () => {
  assert.equal(npcPrice(1000), 600)
  assert.ok(npcPrice(1) >= 1)
})

/* ---------- alur market & jual (tanpa jaringan) ---------- */

function cleanup() {
  for (const jid of ALL_JIDS) {
    db.prepare('DELETE FROM gacha_inventory WHERE jid = ?').run(jid)
    db.prepare('DELETE FROM gacha_market WHERE seller = ? OR buyer = ?').run(jid, jid)
    db.prepare('DELETE FROM gacha_dust WHERE jid = ?').run(jid)
    db.prepare('DELETE FROM gacha_pity WHERE jid = ?').run(jid)
    db.prepare('DELETE FROM gacha_daily WHERE jid = ?').run(jid)
    db.prepare('DELETE FROM gacha_achievements WHERE jid = ?').run(jid)
    db.prepare('DELETE FROM gacha_trades WHERE from_jid = ? OR to_jid = ?').run(jid, jid)
    db.prepare('DELETE FROM gacha_auctions WHERE seller = ?').run(jid)
    db.prepare('DELETE FROM gacha_flags WHERE jid = ?').run(jid)
    userDb.prepare('DELETE FROM users WHERE jid = ?').run(jid)
  }
  db.prepare('DELETE FROM gacha_pulls WHERE jid IN (?, ?)').run(SELLER, BUYER)
}

cleanup()
gacha.addCard(SELLER, 'check-card-1', 'holo', 1, 'legendary')
addReward(SELLER, { gold: 0 })
addReward(BUYER, { gold: 5000 })

check('kartu tersimpan di koleksi', () => {
  const row = gacha.findCard(SELLER, 'check-card-1')
  assert.ok(row, 'kartu tidak ditemukan')
  assert.equal(row.amount, 1)
  assert.equal(row.tier, 'legendary')
})

let listingId = null

check('pasang listing & kartu terkunci', () => {
  const res = gacha.listCard(SELLER, 'check-card-1', 3000)
  assert.equal(res.error, undefined, res.error)
  listingId = res.listingId
  assert.ok(listingId > 0)
  assert.equal(gacha.findCard(SELLER, 'check-card-1').locked, 1)
})

check('harga di atas cap ditolak', () => {
  gacha.addCard(SELLER, 'check-card-2', 'normal', 1, 'common')
  const res = gacha.listCard(SELLER, 'check-card-2', 999999)
  assert.equal(res.error, 'price_cap')
})

check('kartu terkunci tidak bisa dijual NPC / di-dust', () => {
  assert.equal(gacha.sellToNpc(SELLER, 'check-card-1', 1).error, 'locked')
  assert.equal(gacha.dustCard(SELLER, 'check-card-1', 1).error, 'locked')
})

check('penjual tidak bisa beli listing sendiri', () => {
  assert.equal(gacha.buyListing(SELLER, listingId).error, 'self_buy')
})

check('pembeli tanpa gold ditolak', () => {
  const res = gacha.buyListing(POOR, listingId)
  assert.equal(res.error, 'insufficient_gold')
})

check('pembelian memindahkan kartu & gold (fee 5%)', () => {
  const sellerBefore = getBalance(SELLER).gold
  const buyerBefore = getBalance(BUYER).gold
  const res = gacha.buyListing(BUYER, listingId)
  assert.equal(res.error, undefined, res.error)
  assert.equal(res.price, 3000)

  const fee = Math.floor(3000 * 0.05)
  assert.equal(res.fee, fee)
  assert.equal(getBalance(SELLER).gold, sellerBefore + 3000 - fee)
  assert.equal(getBalance(BUYER).gold, buyerBefore - 3000)

  assert.ok(!gacha.findCard(SELLER, 'check-card-1'), 'kartu masih di penjual')
  const bought = gacha.findCard(BUYER, 'check-card-1')
  assert.ok(bought, 'kartu tidak sampai ke pembeli')
  assert.equal(bought.variant, 'holo')
})

check('listing tidak bisa dibeli dua kali', () => {
  assert.equal(gacha.buyListing(BUYER, listingId).error, 'not_active')
})

check('jual NPC mengembalikan 60% nilai', () => {
  gacha.addCard(BUYER, 'check-card-9', 'holo', 1, 'legendary')
  const before = getBalance(BUYER).gold
  const res = gacha.sellToNpc(BUYER, 'check-card-9', 1)
  assert.equal(res.error, undefined, res.error)
  assert.equal(res.price, npcPrice(TIERS.legendary.value * VARIANT_MULT.holo))
  assert.equal(getBalance(BUYER).gold, before + res.price)
  assert.ok(!gacha.findCard(BUYER, 'check-card-9'))
})

check('dust dari kartu duplikat', () => {
  gacha.addCard(BUYER, 'check-card-3', 'normal', 3, 'epic')
  const res = gacha.dustCard(BUYER, 'check-card-3', 2)
  assert.equal(res.error, undefined, res.error)
  assert.ok(res.gained > 0)
  assert.equal(gacha.findCard(BUYER, 'check-card-3').amount, 1)
})

check('daily mengklaim gold lalu kena cooldown', () => {
  assert.equal(gacha.claimDaily(BUYER).success, true)
  assert.equal(gacha.claimDaily(BUYER).error, 'cooldown')
})

check('modal awal hanya sekali per user', () => {
  const fresh = 'check-fresh@s.whatsapp.net'
  const D = new Database('./session/gacha.sqlite')
  D.prepare('DELETE FROM gacha_flags WHERE jid = ?').run(fresh)
  D.prepare('DELETE FROM gacha_gifts WHERE from_jid = ?').run(fresh)
  D.close()
  userDb.prepare('DELETE FROM users WHERE jid = ?').run(fresh)

  const first = gacha.claimStarter(fresh)
  assert.equal(first.claimed, true)
  assert.equal(first.amount, 500)
  assert.equal(getBalance(fresh).gold, 500)

  const second = gacha.claimStarter(fresh)
  assert.equal(second.claimed, false, 'modal awal tidak boleh dobel')
  assert.equal(getBalance(fresh).gold, 500)

  userDb.prepare('DELETE FROM users WHERE jid = ?').run(fresh)
  const D2 = new Database('./session/gacha.sqlite')
  D2.prepare('DELETE FROM gacha_flags WHERE jid = ?').run(fresh)
  D2.close()
})

check('gold cukup untuk buka pack setelah modal awal', () => {
  const { listPacks } = gacha
  const cheapest = listPacks().reduce((a, b) => (a.price < b.price ? a : b))
  assert.ok(cheapest.price <= 500, `pack termurah ${cheapest.price}G harus <= modal awal 500G`)
})

/* ---------- lelang ---------- */

check('lelang: bid kalah auto-refund & pemenang dapat kartu', () => {
  const bidder = 'check-bidder@s.whatsapp.net'
  const loser = 'check-loser@s.whatsapp.net'
  for (const j of [bidder, loser]) {
    userDb.prepare('DELETE FROM users WHERE jid = ?').run(j)
    db.prepare('DELETE FROM gacha_inventory WHERE jid = ?').run(j)
  }
  addReward(bidder, { gold: 2000 })
  addReward(loser, { gold: 2000 })
  gacha.addCard(SELLER, 'check-auc-1', 'holo', 1, 'legendary')

  const auc = gacha.startAuction(SELLER, 'check-auc-1', 500, 60_000)
  assert.equal(auc.error, undefined, auc.error)

  const b1 = gacha.placeBid(loser, auc.auctionId, 600)
  assert.equal(b1.error, undefined, b1.error)
  assert.equal(getBalance(loser).gold, 1400)

  const b2 = gacha.placeBid(bidder, auc.auctionId, 900)
  assert.equal(b2.error, undefined, b2.error)
  assert.equal(getBalance(loser).gold, 2000, 'bid kalah harus refund penuh')

  const st = gacha.settleAuction(auc.auctionId)
  assert.equal(st.error, undefined, st.error)
  assert.equal(st.winner, bidder)
  assert.equal(st.fee, Math.floor(900 * 0.05))
  assert.ok(gacha.findCard(bidder, 'check-auc-1'), 'pemenang tidak dapat kartu')
  assert.ok(!gacha.findCard(SELLER, 'check-auc-1'), 'kartu masih di penjual')

  userDb.prepare('DELETE FROM users WHERE jid = ?').run(bidder)
  userDb.prepare('DELETE FROM users WHERE jid = ?').run(loser)
  db.prepare('DELETE FROM gacha_inventory WHERE jid IN (?, ?)').run(bidder, loser)
})

check('lelang: tanpa penawar kartu balik ke penjual', () => {
  gacha.addCard(SELLER, 'check-auc-2', 'normal', 1, 'rare')
  const auc = gacha.startAuction(SELLER, 'check-auc-2', 100, 60_000)
  assert.equal(auc.error, undefined, auc.error)
  const st = gacha.settleAuction(auc.auctionId)
  assert.equal(st.unsold, true)
  assert.ok(gacha.findCard(SELLER, 'check-auc-2'), 'kartu tidak kembali')
})

check('lelang: tidak bisa menawar lelang sendiri', () => {
  gacha.addCard(SELLER, 'check-auc-3', 'normal', 1, 'rare')
  const auc = gacha.startAuction(SELLER, 'check-auc-3', 100, 60_000)
  assert.equal(gacha.placeBid(SELLER, auc.auctionId, 200).error, 'self_bid')
  gacha.settleAuction(auc.auctionId)
})

/* ---------- trade & hadiah ---------- */

check('trade: kartu + gold berpindah tangan', () => {
  gacha.addCard(SELLER, 'check-trade-1', 'holo', 1, 'epic')
  const sellerGold = getBalance(SELLER).gold
  const buyerGold = getBalance(BUYER).gold

  const offer = gacha.offerTrade(SELLER, BUYER, { cardId: 'check-trade-1', gold: 200 })
  assert.equal(offer.error, undefined, offer.error)
  assert.equal(gacha.findCard(SELLER, 'check-trade-1').locked, 1, 'kartu offer harus terkunci')

  const res = gacha.acceptTrade(BUYER, offer.tradeId)
  assert.equal(res.error, undefined, res.error)
  assert.ok(gacha.findCard(BUYER, 'check-trade-1'), 'kartu tidak sampai')
  assert.ok(!gacha.findCard(SELLER, 'check-trade-1'), 'kartu masih di pengirim')
  assert.equal(getBalance(SELLER).gold, sellerGold - 200)
  assert.equal(getBalance(BUYER).gold, buyerGold + 200)
})

check('trade: decline mengunlock kartu', () => {
  gacha.addCard(SELLER, 'check-trade-2', 'normal', 1, 'rare')
  const offer = gacha.offerTrade(SELLER, BUYER, { cardId: 'check-trade-2' })
  assert.equal(gacha.declineTrade(BUYER, offer.tradeId).success, true)
  assert.equal(gacha.findCard(SELLER, 'check-trade-2').locked, 0, 'kartu harus ter-unlock')
})

check('hadiah: kartu pindah & self-gift ditolak', () => {
  gacha.addCard(SELLER, 'check-gift-1', 'normal', 1, 'common')
  assert.equal(gacha.giftCard(SELLER, SELLER, 'check-gift-1').error, 'self_gift')
  const res = gacha.giftCard(SELLER, BUYER, 'check-gift-1')
  assert.equal(res.error, undefined, res.error)
  assert.ok(gacha.findCard(BUYER, 'check-gift-1'), 'kartu hadiah tidak sampai')
})

/* ---------- achievement ---------- */

check('achievement: terbuka sekali & tidak dobel reward', () => {
  userDb.prepare('DELETE FROM users WHERE jid = ?').run(BUYER)
  db.prepare('DELETE FROM gacha_achievements WHERE jid = ?').run(BUYER)
  db.prepare('DELETE FROM gacha_pulls WHERE jid = ?').run(BUYER)

  db.prepare('INSERT INTO gacha_pulls (jid, pack_id, card_id, variant, tier, pulled_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(BUYER, 'starter', 'check-ach-1', 'normal', 'common', Date.now())

  const first = gacha.checkAchievements(BUYER)
  assert.ok(first.length >= 1, 'harus ada achievement terbuka')
  const afterFirst = getBalance(BUYER).gold
  const second = gacha.checkAchievements(BUYER)
  assert.equal(second.length, 0, 'achievement tidak boleh terbuka dua kali')
  assert.equal(getBalance(BUYER).gold, afterFirst, 'reward tidak boleh dobel')
})

cleanup()
db.close()
userDb.close()

console.log(`\n${passed} cek lolos${failed ? `, ${failed} gagal` : ''}`)
process.exit(failed ? 1 : 0)

