'use strict';
/*
 * Poker server: No-Limit Hold'em cash tables with a neutral server-side dealer,
 * admin-created accounts, a chip cashier and a house fee. Node 18+, no dependencies.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { E, newState, newSeat, evalBest, handName, startingHandName, money } = require('./engine');

const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC = path.join(__dirname, 'public');
const TZ = process.env.TZ || 'Europe/Tirane';
const SESSION_MS = 30 * 864e5;
const RATHOLE_MS = 2 * 3600e3;      // No Rathole: leave and come back within 2h -> buy in for at least what you left with
const IDLE_STAND_MS = 10 * 60e3;    // sitting out or busted for 10 min -> stood up and cashed out
const REQUEST_MS = 5 * 60e3;        // buy-in requests expire after 5 min

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };

/* ================= Storage ================= */
let db;
function freshDb() {
  return {
    users: {}, sessions: {}, ledger: [], tables: {}, requests: {},
    clubs: {},              // one club per admin: its own players, tables, chips and fees
    deposits: {},           // crypto payments players sent (checked on the blockchain; chips added by the admin)
    rake: { byTable: {} },
    seq: { ledger: 0 }, created: Date.now()
  };
}
function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') { console.error(`Could not read ${DB_FILE}:`, e.message); process.exit(1); }
    db = freshDb();
  }
  db = Object.assign(freshDb(), db);
}
let saveTimer = null;
function save() { if (!saveTimer) saveTimer = setTimeout(flushDb, 300); }
function flushDb() {
  clearTimeout(saveTimer); saveTimer = null;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(9).toString('base64url');
const dayKey = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });

/* ================= Accounts ================= */
async function hashPw(pw, salt) { return (await scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 })).toString('hex'); }
async function checkPw(u, pw) {
  const h = Buffer.from(await hashPw(pw, u.salt), 'hex');
  const s = Buffer.from(u.hash, 'hex');
  return h.length === s.length && crypto.timingSafeEqual(h, s);
}
const findUser = name => Object.values(db.users).find(u => u.username.toLowerCase() === String(name).toLowerCase());
function validUsername(n) {
  n = String(n || '').trim();
  if (!/^[A-Za-z0-9_.-]{3,20}$/.test(n)) bad('Usernames are 3 to 20 letters, numbers, dots, dashes or underscores.');
  return n;
}
function validPassword(p) {
  p = String(p || '');
  if (p.length < 6 || p.length > 100) bad('Passwords need at least 6 characters.');
  return p;
}
async function createUser(username, password, role) {
  username = validUsername(username); password = validPassword(password);
  if (findUser(username)) bad('That username is taken.');
  const salt = crypto.randomBytes(16).toString('hex');
  const u = { id: 'u' + newId(), username, role, salt, hash: await hashPw(password, salt), wallet: 0, disabled: false, created: Date.now(), lastLogin: 0 };
  db.users[u.id] = u; save();
  return u;
}
function newSession(u) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.sessions[sha(token)] = { uid: u.id, exp: Date.now() + SESSION_MS };
  u.lastLogin = Date.now(); save();
  return token;
}
function killSessions(uid) { for (const [k, s] of Object.entries(db.sessions)) if (s.uid === uid) delete db.sessions[k]; save(); }
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
function userOf(req) {
  const tok = cookies(req).sid;
  if (!tok) return null;
  const s = db.sessions[sha(tok)];
  if (!s || s.exp < Date.now()) return null;
  const u = db.users[s.uid];
  return u && !u.disabled ? u : null;
}
function setCookie(req, res, token, maxAge) {
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
}
const needUser = u => u || bad('Please log in.', 401);
const needAdmin = u => (needUser(u).role === 'admin' ? u : bad('Admins only.', 403));
const needPlayer = u => (needUser(u).role === 'player' ? u : bad('The admin account watches but does not play. Make yourself a player account to play.', 403));
const pubUser = u => ({ id: u.id, username: u.username, role: u.role, wallet: u.wallet });

/* ================= Clubs: every admin runs a separate club ================= */
// A player belongs to the club of the admin who created them (u.club = that admin's id).
// Tables, chips, fees and requests are only visible inside their own club.
const clubOf = u => (u ? (u.role === 'admin' ? u.id : u.club) : null);
function club(cid) {
  if (!db.clubs[cid]) db.clubs[cid] = { deposits: 0, withdrawals: 0, rake: { total: 0, byDay: {}, recent: [] }, feeBase: 0, resets: [], bjHouse: 0 };
  const c = db.clubs[cid];
  delete c.wallet; delete c.wallets; // payment addresses are fixed for all clubs (PAY_ADDRESSES)
  return c;
}
const sameClub = (u, T) => !!T && !!clubOf(u) && T.club === clubOf(u);
/* ================= Crypto payments (test) =================
   Players can send crypto to their club's addresses. The server checks each payment on the
   blockchain and shows the admin how much arrived and how fast. Chips are never added
   automatically: the admin adds them by hand. */
const TRANSFER_TOPIC = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const CHAINS = {
  56: { name: 'BNB Smart Chain', hex: '0x38', native: { name: 'BNB', symbol: 'BNB', decimals: 18 }, explorer: 'https://bscscan.com/tx/', explorerName: 'BscScan', trustId: 20000714,
    rpc: ['https://bsc-dataseed.binance.org', 'https://bsc-rpc.publicnode.com'] },
  1: { name: 'Ethereum', hex: '0x1', native: { name: 'Ether', symbol: 'ETH', decimals: 18 }, explorer: 'https://etherscan.io/tx/', explorerName: 'Etherscan', trustId: 60,
    rpc: ['https://ethereum-rpc.publicnode.com', 'https://eth.llamarpc.com'] },
  8453: { name: 'Base', hex: '0x2105', native: { name: 'Ether', symbol: 'ETH', decimals: 18 }, explorer: 'https://basescan.org/tx/', explorerName: 'BaseScan', trustId: 60,
    rpc: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'] }
};
const NETS = {
  btc: { name: 'Bitcoin', explorer: 'https://mempool.space/tx/', explorerName: 'mempool.space', api: ['https://mempool.space/api', 'https://blockstream.info/api'] },
  tron: { name: 'TRON', explorer: 'https://tronscan.org/#/transaction/', explorerName: 'Tronscan', api: ['https://api.trongrid.io'] }
};
// Official token contracts, checked against Tether, Circle, TRON and the block explorers.
const COINS = {
  'eth': { label: 'ETH · Ethereum', symbol: 'ETH', kind: 'evm', chain: 1, token: null, decimals: 18 },
  'usdt-eth': { label: 'USDT · Ethereum (ERC20)', symbol: 'USDT', kind: 'evm', chain: 1, token: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
  'usdt-trc20': { label: 'USDT · TRON (TRC20)', symbol: 'USDT', kind: 'tron', token: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
  'btc': { label: 'BTC · Bitcoin', symbol: 'BTC', kind: 'btc', decimals: 8 },
  'usdt-bsc': { label: 'USDT · BNB Smart Chain (BEP20)', symbol: 'USDT', kind: 'evm', chain: 56, token: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
  'bnb': { label: 'BNB · BNB Smart Chain', symbol: 'BNB', kind: 'evm', chain: 56, token: null, decimals: 18 },
  'usdc-eth': { label: 'USDC · Ethereum (ERC20)', symbol: 'USDC', kind: 'evm', chain: 1, token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  'usdc-base': { label: 'USDC · Base', symbol: 'USDC', kind: 'evm', chain: 8453, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 }
};
// Where players' crypto goes: the same addresses for every club (checked: EIP-55 and bech32 checksums OK).
// USDT on TRON (TRC20) needs a TRON address that starts with T; add it here as 'usdt-trc20' to turn it on.
const PAY_ADDRESSES = {
  'eth': '0xCded355Feb4C25c2c9745ab31733D60bd7561b4F',
  'usdt-eth': '0xCded355Feb4C25c2c9745ab31733D60bd7561b4F',
  'btc': 'bc1qey3sz3fzqdp4e0p6rurqz48g4090v8aqzuhvwv'
};
const ADDRESS_HELP = {
  evm: 'starts with 0x and has 40 characters after it',
  btc: 'starts with bc1, 1 or 3',
  tron: 'starts with T and has 34 characters'
};
const netOf = coin => (coin.kind === 'evm' ? CHAINS[coin.chain] : NETS[coin.kind]);
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function tronHex(addr) {
  // TRON address (T…) -> the 20-byte hex used in contract logs, or null if the address is not valid.
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) return null;
  let n = 0n;
  for (const ch of addr) n = n * 58n + BigInt(B58.indexOf(ch));
  const buf = Buffer.from(n.toString(16).padStart(50, '0'), 'hex');
  const body = buf.subarray(0, 21), sum = buf.subarray(21);
  const chk = crypto.createHash('sha256').update(crypto.createHash('sha256').update(body).digest()).digest().subarray(0, 4);
  return body[0] === 0x41 && chk.equals(sum) ? body.subarray(1).toString('hex') : null;
}
function validAddress(coin, a) {
  if (coin.kind === 'evm') return /^0x[0-9a-fA-F]{40}$/.test(a);
  if (coin.kind === 'btc') return /^bc1[02-9ac-hj-np-z]{8,87}$/.test(a) || /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a);
  if (coin.kind === 'tron') return !!tronHex(a);
  return false;
}
function normHash(coin, h) {
  h = String(h || '').trim();
  if (coin.kind === 'evm') return /^0x[0-9a-fA-F]{64}$/.test(h) ? h : null;
  h = h.replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(h) ? h.toLowerCase() : null;
}
const TRUST_SLIP = { 1: 60, 56: 20000714, 8453: 8453, btc: 0, tron: 195 };
function coinPublic(key, address) {
  const k = COINS[key], net = netOf(k), slip = TRUST_SLIP[k.kind === 'evm' ? k.chain : k.kind];
  const o = { key, address, label: k.label, symbol: k.symbol, kind: k.kind, decimals: k.decimals, network: net.name,
    trustAsset: `c${slip}${k.token ? '_t' + k.token : ''}` };
  if (k.kind === 'evm') Object.assign(o, { token: k.token, chainId: k.chain, chainHex: net.hex, chainName: net.name, nativeCurrency: net.native, rpcUrls: [net.rpc[0]], explorer: net.explorer, trustId: net.trustId });
  if (k.kind === 'tron') o.token = k.token;
  return o;
}
// A QR code is only shown if its file holds exactly the address in PAY_ADDRESSES.
const PAY_QR = {};
for (const [k, file] of Object.entries({ 'eth': 'qr-evm.svg', 'usdt-eth': 'qr-evm.svg', 'btc': 'qr-btc.svg' })) {
  try {
    const m = /<desc>([^<]*)<\/desc>/.exec(fs.readFileSync(path.join(__dirname, 'public', file), 'utf8'));
    if (m && m[1] === PAY_ADDRESSES[k]) PAY_QR[k] = '/' + file;
    else console.warn(`QR code ${file} does not match the ${k} address; not showing it.`);
  } catch (e) { /* no QR file */ }
}
function payOptions() { return Object.keys(COINS).filter(k => PAY_ADDRESSES[k]).map(k => Object.assign(coinPublic(k, PAY_ADDRESSES[k]), { qr: PAY_QR[k] || '' })); }
for (const [k, a] of Object.entries(PAY_ADDRESSES)) if (!COINS[k] || !validAddress(COINS[k], a)) throw new Error(`Payment address for ${k} is not valid: ${a}`);
function toUnits(str, dec) {
  const m = /^(\d{1,18})(?:\.(\d+))?$/.exec(String(str == null ? '' : str).trim());
  if (!m || (m[2] || '').length > dec) return null;
  return BigInt(m[1] + (m[2] || '').padEnd(dec, '0'));
}
function fromUnits(u, dec) {
  const s = BigInt(u).toString().padStart(dec + 1, '0');
  const i = s.slice(0, -dec), f = s.slice(-dec).replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
}
const urlsFor = (envKey, fallback) => { const own = String(process.env[envKey] || '').split(',').map(x => x.trim()).filter(Boolean); return own.length ? own : fallback; };
async function tryAll(urls, fn) {
  let last = null;
  for (const u of urls) { try { return await fn(u); } catch (e) { last = e; } }
  throw last || new Error('No blockchain connection');
}
const rpc = (chainId, method, params) => tryAll(urlsFor('RPC_' + chainId, CHAINS[chainId].rpc), async url => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'RPC error');
  return j.result;
});
const btcApi = path => tryAll(urlsFor('BTC_API', NETS.btc.api), async base => {
  const r = await fetch(base + path, { signal: AbortSignal.timeout(8000) });
  if (r.status === 404 || r.status === 400) return null; // not seen yet
  if (!r.ok) throw new Error('Bitcoin API ' + r.status);
  return r.json();
});
const tronApi = (path, body) => tryAll(urlsFor('TRON_API', NETS.tron.api), async base => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('TRON API ' + r.status);
  return r.json();
});
const DEPOSIT_WAIT_MS = 30 * 60e3, DEPOSIT_SEEN_WAIT_MS = 24 * 3600e3;
function settle(d, coin, got) {
  d.received = got.toString();
  if (got > 0n) d.status = 'confirmed';
  else { d.status = 'failed'; d.error = `This transaction didn't send ${coin.symbol} to the club's ${netOf(coin).name} address.`; }
}
const giveUp = d => { if (Date.now() - d.t > (d.seenAt ? DEPOSIT_SEEN_WAIT_MS : DEPOSIT_WAIT_MS)) d.status = 'notfound'; };
async function checkEvm(d, coin) {
  const to = String(d.to).toLowerCase();
  const rc = await rpc(coin.chain, 'eth_getTransactionReceipt', [d.hash]);
  if (!rc) return giveUp(d);
  if (rc.status !== '0x1') { d.status = 'failed'; d.error = 'The transaction failed on the blockchain. No money moved.'; return; }
  let got = 0n;
  if (coin.token) {
    for (const lg of rc.logs || []) {
      const t = (lg.topics || []).map(x => String(x).toLowerCase().replace(/^0x/, ''));
      if (String(lg.address).toLowerCase() === coin.token.toLowerCase() && t[0] === TRANSFER_TOPIC && t[2] && '0x' + t[2].slice(-40) === to) got += BigInt(lg.data);
    }
  } else {
    const tx = await rpc(coin.chain, 'eth_getTransactionByHash', [d.hash]);
    if (tx && String(tx.to || '').toLowerCase() === to) got = BigInt(tx.value);
  }
  const blk = await rpc(coin.chain, 'eth_getBlockByNumber', [rc.blockNumber, false]);
  d.blockTime = blk && blk.timestamp ? parseInt(blk.timestamp, 16) * 1000 : Date.now();
  settle(d, coin, got);
}
async function checkBtc(d, coin) {
  const tx = await btcApi('/tx/' + d.hash);
  if (!tx) return giveUp(d);
  let got = 0n;
  for (const o of tx.vout || []) if (o.scriptpubkey_address === d.to) got += BigInt(o.value);
  if (got === 0n) return settle(d, coin, 0n);
  if (!tx.status || !tx.status.confirmed) {
    if (!d.seenAt) d.seenAt = Date.now(); // first seen on the network, waiting for a block
    d.received = got.toString(); return giveUp(d);
  }
  d.blockTime = (tx.status.block_time || Math.floor(Date.now() / 1000)) * 1000;
  settle(d, coin, got);
}
async function checkTron(d, coin) {
  const info = await tronApi('/wallet/gettransactioninfobyid', { value: d.hash });
  if (!info || !info.blockNumber) return giveUp(d);
  if (info.result === 'FAILED' || (info.receipt && info.receipt.result && info.receipt.result !== 'SUCCESS')) { d.status = 'failed'; d.error = 'The transaction failed on the blockchain. No money moved.'; return; }
  const token = tronHex(coin.token), to = tronHex(d.to);
  let got = 0n;
  for (const lg of info.log || []) {
    const t = (lg.topics || []).map(x => String(x).toLowerCase());
    if (String(lg.address).toLowerCase().replace(/^41/, '') === token && t[0] === TRANSFER_TOPIC && t[2] && t[2].slice(-40) === to) got += BigInt('0x' + (lg.data || '0'));
  }
  d.blockTime = info.blockTimeStamp || Date.now();
  if (!d.signedAt) { // when the wallet signed it, for "how fast" on pasted payments
    try { const tx = await tronApi('/wallet/gettransactionbyid', { value: d.hash }); if (tx && tx.raw_data && tx.raw_data.timestamp) d.signedAt = tx.raw_data.timestamp; } catch (e) { /* optional */ }
  }
  settle(d, coin, got);
}
async function checkDeposit(d) {
  const coin = COINS[d.coin];
  if (coin.kind === 'evm') return checkEvm(d, coin);
  if (coin.kind === 'btc') return checkBtc(d, coin);
  if (coin.kind === 'tron') return checkTron(d, coin);
}
let depositCheckBusy = false;
async function checkDeposits() {
  if (depositCheckBusy) return;
  depositCheckBusy = true;
  try {
    for (const d of Object.values(db.deposits)) {
      const coin = COINS[d.coin];
      const every = coin.kind === 'btc' ? 20000 : 4000; // Bitcoin blocks are ~10 minutes apart
      if (d.status !== 'checking' || Date.now() - (d.checkedAt || 0) < every) continue;
      d.checkedAt = Date.now();
      const seen = !!d.seenAt;
      try { await checkDeposit(d); d.netError = ''; }
      catch (e) { d.netError = "Can't reach the blockchain right now. Trying again…"; }
      if (d.status === 'checking') { if (!seen && d.seenAt) { dirty.admin = true; save(); schedule(); } continue; }
      if (d.status === 'confirmed') {
        const amt = fromUnits(d.received, coin.decimals);
        notify(d.uid, `Your ${amt} ${coin.symbol} arrived. The admin will add your chips.`);
        notifyAdmin(d.club, `${d.username}'s ${amt} ${coin.symbol} is confirmed on the blockchain.`);
      }
      dirty.admin = true; save(); schedule();
    }
  } finally { depositCheckBusy = false; }
}
function pubDeposit(d) {
  const coin = COINS[d.coin], net = netOf(coin);
  // How fast: from when it was sent (wallet button) or signed (TRON) to when its block was made.
  const start = d.via === 'wallet' ? d.sentAt : d.signedAt || d.seenAt || 0;
  return {
    id: d.id, username: d.username, coin: d.coin, symbol: coin.symbol, network: net.name, amount: d.amount,
    received: fromUnits(d.received || '0', coin.decimals), hash: d.hash, from: d.from, via: d.via, status: d.status,
    error: d.error || '', netError: d.netError || '', t: d.t, blockTime: d.blockTime || 0, seen: !!d.seenAt,
    speed: d.blockTime && start ? Math.max(0, Math.round((d.blockTime - start) / 1000)) : null,
    chips: d.chips || 0, by: d.creditedBy || '', explorer: net.explorer + d.hash, explorerName: net.explorerName
  };
}
function myDeposit(admin, id) {
  const d = db.deposits[String(id || '')];
  if (!d || d.club !== admin.id) bad('That payment is gone.', 404);
  return d;
}

function myPlayer(admin, uid) {
  const u = db.users[String(uid || '')];
  if (!u || u.role !== 'player' || u.club !== admin.id) bad('No such player.', 404);
  return u;
}

// Login throttling: 5 wrong passwords for one username locks it for 10 minutes.
const fails = new Map();
function locked(key) { const f = fails.get(key); return !!(f && f.until > Date.now()); }
function failed(key) {
  const f = fails.get(key) || { n: 0, until: 0 };
  f.n++;
  if (f.n >= 5) { f.until = Date.now() + 10 * 60e3; f.n = 0; }
  fails.set(key, f);
}

/* ================= Money ================= */
function cents(x, what = 'amount') {
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 0) bad(`Enter an ${what}.`);
  const c = Math.round(n * 100);
  if (c <= 0 || c > 1e12) bad(`That ${what} isn't allowed.`);
  return c;
}
function addLedger(e) {
  e.id = ++db.seq.ledger; e.t = Date.now();
  db.ledger.push(e);
  if (db.ledger.length > 50000) db.ledger.splice(0, db.ledger.length - 50000);
  dirty.admin = true; save();
  return e;
}
function move(u, amount, type, extra) {
  u.wallet += amount;
  addLedger(Object.assign({ type, uid: u.id, username: u.username, club: clubOf(u), amount, bal: u.wallet }, extra));
  dirty.users.add(u.id); schedule();
}
function recordRake(T, h) {
  const r = club(T.club).rake, d = dayKey();
  r.total += h.rake;
  r.byDay[d] = (r.byDay[d] || 0) + h.rake;
  db.rake.byTable[T.id] = (db.rake.byTable[T.id] || 0) + h.rake;
  r.recent.push({ t: Date.now(), table: T.id, label: label(T), hand: h.id, pot: h.pot, fee: h.rake });
  if (r.recent.length > 2000) r.recent.splice(0, r.recent.length - 2000);
  dirty.admin = true;
}

/* ================= Tables ================= */
const decks = new Map(); // dealt cards live only in server memory
const deckOf = T => { if (!decks.has(T.id)) decks.set(T.id, { hid: -1, deck: [], holes: {} }); return decks.get(T.id); };
const label = T => `NLH ${money(T.cfg.sb)}/${money(T.cfg.bb)}`;
const openTables = () => Object.values(db.tables).filter(T => T.status === 'open');
function getOpenTable(id, u) {
  const T = db.tables[String(id || '')];
  if (!T || T.status !== 'open' || !sameClub(u, T)) bad('That table is closed.', 404);
  return T;
}
const pendingFor = (tid, uid) => Object.values(db.requests).find(r => r.tid === tid && r.uid === uid);
const seatReserved = (tid, seat) => Object.values(db.requests).find(r => r.tid === tid && r.kind === 'sit' && r.seat === seat);
const seatOf = (T, uid) => T.state.seats.findIndex(s => s && s.pid === uid);

function makeCfg(b) {
  const num = (v, lo, hi, name) => { const n = Number(v); if (!Number.isFinite(n) || n < lo || n > hi) bad(`${name} must be between ${lo} and ${hi}.`); return n; };
  const sb = Math.round(num(b.sb, 0.01, 1e6, 'Small blind') * 100);
  const bb = Math.round(num(b.bb, 0.01, 1e6, 'Big blind') * 100);
  if (bb < sb) bad('The big blind must be at least the small blind.');
  const min = Math.round(num(b.min, 0.01, 1e9, 'Minimum buy-in') * 100);
  const max = Math.round(num(b.max, 0.01, 1e9, 'Maximum buy-in') * 100);
  if (min < bb) bad('The minimum buy-in must be at least one big blind.');
  if (max < min) bad('The maximum buy-in must be at least the minimum.');
  const anteBB = num(b.anteBB || 0, 0, 5, 'Ante');
  const fee = num(b.fee || 0, 0, 20, 'Fee');
  const capBB = num(b.capBB || 0, 0, 50, 'Fee cap');
  return {
    sb, bb, min, max, anteBB, ante: Math.round(anteBB * bb), fee, capBB, cap: Math.round(capBB * bb),
    size: Math.round(num(b.size, 2, 9, 'Table size')), turn: Math.round(num(b.turn, 5, 120, 'Action time')),
    hours: num(b.hours, 0.5, 72, 'Game length'),
    anon: !!b.anon, rathole: !!b.rathole, auth: !!b.auth, nfnd: !!b.nfnd
  };
}
const pubCfg = c => ({ sb: c.sb, bb: c.bb, min: c.min, max: c.max, ante: c.ante, anteBB: c.anteBB, fee: c.fee, cap: c.cap, capBB: c.capBB, size: c.size, turn: c.turn, hours: c.hours, anon: c.anon, rathole: c.rathole, auth: c.auth, nfnd: c.nfnd });

function limits(T, u) {
  const c = T.cfg, L = T.lefts[u.id];
  const rh = c.rathole && L && Date.now() - L.t < RATHOLE_MS ? L.amt : 0;
  return { min: Math.max(c.min, rh), max: Math.max(c.max, rh), rathole: rh > c.min ? rh : 0 };
}

// Every change to a table goes through here: pays out leavers, books the fee, saves, pushes updates.
function changed(T) {
  const S = T.state;
  S.v++;
  while (S.out.length) {
    const o = S.out.shift(), u = db.users[o.pid];
    if (!u) continue;
    if (o.stack > 0) move(u, o.stack, 'cashout', { table: T.id, note: label(T) });
    T.lefts[u.id] = { amt: o.stack, t: Date.now() };
  }
  if (S.h.ph === 'show' && T.doneHand !== S.h.id) {
    T.doneHand = S.h.id; T.hands = (T.hands || 0) + 1;
    if (S.h.rake > 0) recordRake(T, S.h);
  }
  dirty.tables.add(T.id); dirty.lobby = true; dirty.admin = true;
  save(); schedule();
}
function beforeStart(T) {
  if (T.closing) return false;
  const S = T.state, now = Date.now();
  S.seats.forEach(s => { if (s && !s.so && !online(T.id, s.pid)) { s.so = true; s.soAt = now; E.log(S, `${s.nick} is away and sits out`); } });
  return true;
}
function closeTable(T, why) {
  const S = T.state;
  if (E.live(S)) E.voidHand(S, 'The table closed during the hand. Bets were returned.');
  S.seats.forEach((s, i) => { if (s) { S.out.push({ pid: s.pid, stack: s.stack + s.tot, seat: i }); S.seats[i] = null; } });
  for (const r of Object.values(db.requests)) if (r.tid === T.id) { delete db.requests[r.id]; notify(r.uid, 'Your buy-in request was cancelled because the table closed.'); }
  T.status = 'closed'; T.closing = false; T.closedAt = Date.now();
  E.log(S, why || 'Table closed.');
  decks.delete(T.id);
  changed(T);
}
function doSit(T, u, seat, amount) {
  const S = T.state;
  if (S.seats[seat]) bad('That seat was just taken.');
  if (seatOf(T, u.id) >= 0) bad("You're already seated at this table.");
  if (u.wallet < amount) bad(`Your balance is ${money(u.wallet)}. Ask the admin for chips.`);
  move(u, -amount, 'buyin', { table: T.id, note: label(T) });
  const nick = T.cfg.anon ? `Seat ${seat + 1}` : u.username;
  S.seats[seat] = newSeat(u.id, nick, u.username, amount);
  delete T.lefts[u.id];
  E.log(S, `${nick} sits down with ${money(amount)}`);
  changed(T);
}
function canAddNow(T, s) { return !(E.live(T.state) && (E.inHand(s) || s.tot > 0)); }
function doAdd(T, u, amount) {
  const S = T.state, i = seatOf(T, u.id);
  if (i < 0) bad("You're not seated at this table.");
  const s = S.seats[i];
  if (!canAddNow(T, s)) bad('You can add chips once this hand is over.');
  const lim = limits(T, u);
  if (s.stack + amount > lim.max) bad(`You can have at most ${money(lim.max)} on the table.`);
  if (u.wallet < amount) bad(`Your balance is ${money(u.wallet)}. Ask the admin for chips.`);
  move(u, -amount, 'buyin', { table: T.id, note: label(T) });
  s.stack += amount; s.buyin += amount;
  if (s.so && s.to === 0) s.so = false;
  E.log(S, `${s.nick} adds ${money(amount)}`);
  changed(T);
}
function createRequest(T, u, kind, seat, amount) {
  const r = { id: 'r' + newId(), tid: T.id, uid: u.id, kind, seat, amount, t: Date.now() };
  db.requests[r.id] = r;
  dirty.admin = true; dirty.tables.add(T.id); save(); schedule();
  notifyAdmin(T.club, `${u.username} asks to ${kind === 'sit' ? 'buy in' : 'add'} ${money(amount)} at ${label(T)}`);
  return r;
}

/* ================= Views (each player only ever receives their own cards) ================= */
function tableView(T, u) {
  if (!T || T.status !== 'open' || !sameClub(u, T)) return { closed: true, id: T ? T.id : null };
  const S = T.state, P = deckOf(T), h = S.h, now = Date.now();
  const isAdmin = u.role === 'admin', mi = seatOf(T, u.id);
  const seats = S.seats.map((s, i) => {
    if (!s) { const r = seatReserved(T.id, i); return r ? { reserved: true, mine: r.uid === u.id } : null; }
    const me = s.pid === u.id;
    let cards = s.c || null;
    if (!cards && me && E.live(S) && P.hid === h.id && P.holes[i] && s.st !== 'o') cards = P.holes[i];
    return {
      name: me || isAdmin ? s.uname : s.nick, me, stack: s.stack, bet: s.bet, st: s.st, last: s.last, so: s.so,
      cards, inHand: E.live(S) && E.inHand(s), away: !online(T.id, s.pid)
    };
  });
  let me = null;
  if (mi >= 0) {
    const s = S.seats[mi], cards = seats[mi].cards;
    let hand = '';
    if (cards && s.st !== 'o') hand = h.board.length >= 3 ? handName(evalBest(cards.concat(h.board))) : startingHandName(cards);
    const maxTo = s.bet + s.stack;
    me = {
      seat: mi, hand, net: s.stack + s.tot - s.buyin, toCall: Math.max(0, h.cur - s.bet),
      canRaise: !s.act && s.stack > Math.max(0, h.cur - s.bet), minTo: Math.min(maxTo, h.cur + h.minR), maxTo,
      canAdd: canAddNow(T, s)
    };
  }
  const pend = pendingFor(T.id, u.id);
  return {
    id: T.id, v: S.v, label: label(T), cfg: pubCfg(T.cfg), endsAt: T.endsAt, closing: !!T.closing,
    seats, me, wallet: u.wallet, isAdmin,
    limits: u.role === 'player' ? limits(T, u) : null,
    pending: pend ? { kind: pend.kind, seat: pend.seat, amount: pend.amount } : null,
    h: {
      id: h.id, ph: h.ph, btn: h.btn, board: h.board, cur: h.cur, minR: h.minR, toAct: h.toAct, run: h.run,
      left: h.toAct >= 0 ? Math.max(0, h.dl - now) : 0, res: h.res, won: h.won, rake: h.ph === 'show' ? h.rake : 0,
      pot: E.live(S) ? E.potTotal(S) : 0
    },
    log: S.log.slice(-30)
  };
}
function lobbyFor(u) {
  const opts = clubOf(u) ? payOptions() : [];
  return {
    me: pubUser(u),
    deposit: opts.length ? { options: opts } : null,
    tables: openTables().filter(T => sameClub(u, T)).sort((a, b) => a.created - b.created).map(T => ({
      id: T.id, label: label(T), cfg: pubCfg(T.cfg), endsAt: T.endsAt, closing: !!T.closing,
      seated: T.state.seats.filter(Boolean).length, playing: E.live(T.state),
      mine: seatOf(T, u.id) >= 0, pending: !!pendingFor(T.id, u.id)
    }))
  };
}
function overview(admin) {
  const cid = admin.id, c = club(cid);
  const users = Object.values(db.users).filter(u => u.role === 'player' && u.club === cid);
  const tables = Object.values(db.tables).filter(T => T.club === cid);
  const onTable = {}, at = {};
  let tableChips = 0;
  for (const T of tables) if (T.status === 'open') T.state.seats.forEach(s => {
    if (!s) return;
    const v = s.stack + s.tot;
    onTable[s.pid] = (onTable[s.pid] || 0) + v; tableChips += v;
    (at[s.pid] = at[s.pid] || []).push(label(T));
  });
  const wallets = users.reduce((a, u) => a + u.wallet, 0);
  const issued = c.deposits - c.withdrawals;
  const days = [];
  for (let k = 13; k >= 0; k--) { const d = dayKey(Date.now() - k * 864e5); days.push({ day: d, amt: c.rake.byDay[d] || 0 }); }
  return {
    totals: {
      deposits: c.deposits, withdrawals: c.withdrawals, issued, wallets, tables: tableChips,
      rake: c.rake.total - c.feeBase, rakeAll: c.rake.total, today: c.rake.byDay[dayKey()] || 0, oldBj: c.bjHouse || 0,
      lastReset: c.resets.length ? c.resets[c.resets.length - 1].t : 0,
      // A fee reset only zeroes the counters; the books always count every fee ever taken.
      balanced: issued === wallets + tableChips + c.rake.total + (c.bjHouse || 0)
    },
    resets: c.resets.slice(-20).reverse(),
    deposits: Object.values(db.deposits).filter(d => d.club === cid).sort((a, b) => b.t - a.t).slice(0, 30).map(pubDeposit),
    users: users.sort((a, b) => a.username.localeCompare(b.username)).map(u => ({
      id: u.id, username: u.username, wallet: u.wallet, onTable: onTable[u.id] || 0, at: at[u.id] || [],
      disabled: u.disabled, created: u.created, lastLogin: u.lastLogin, online: [...clients].some(c => c.uid === u.id)
    })),
    requests: Object.values(db.requests).filter(r => db.tables[r.tid] && db.tables[r.tid].club === cid).sort((a, b) => a.t - b.t).map(r => {
      const u = db.users[r.uid], T = db.tables[r.tid];
      return { id: r.id, kind: r.kind, seat: r.seat, amount: r.amount, t: r.t, username: u ? u.username : '?', wallet: u ? u.wallet : 0, label: T ? label(T) : '?' };
    }),
    tables: tables.sort((a, b) => b.created - a.created).slice(0, 40).map(T => ({
      id: T.id, label: label(T), cfg: pubCfg(T.cfg), status: T.status, closing: !!T.closing, endsAt: T.endsAt,
      created: T.created, closedAt: T.closedAt || 0, hands: T.hands || 0, rake: db.rake.byTable[T.id] || 0,
      players: T.state.seats.filter(Boolean).map(s => ({ name: s.uname, stack: s.stack + s.tot }))
    })),
    rakeDays: days,
    rakeRecent: c.rake.recent.slice(-80).reverse()
  };
}

/* ================= Live updates (Server-Sent Events) ================= */
const clients = new Set();
let clientSeq = 0;
const dirty = { tables: new Set(), users: new Set(), lobby: false, admin: false };
let flushTimer = null, lastLobby = 0;
const online = (tid, uid) => { for (const c of clients) if (c.tid === tid && c.uid === uid) return true; return false; };
function sendTo(c, event, data) { try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { /* closed */ } }
function schedule() { if (!flushTimer) flushTimer = setTimeout(flushOut, 40); }
function flushOut() {
  flushTimer = null;
  const now = Date.now();
  const lobbyAll = dirty.lobby && now - lastLobby > 800;
  if (lobbyAll) { lastLobby = now; dirty.lobby = false; }
  for (const c of clients) {
    const u = db.users[c.uid];
    if (!u || u.disabled) { try { c.res.end(); } catch (e) {} clients.delete(c); continue; }
    if (c.tid && dirty.tables.has(c.tid)) sendTo(c, 'table', tableView(db.tables[c.tid], u));
    if (lobbyAll || dirty.users.has(u.id)) sendTo(c, 'lobby', lobbyFor(u));
    if (dirty.admin && u.role === 'admin') sendTo(c, 'admin', {});
  }
  dirty.tables.clear(); dirty.users.clear(); dirty.admin = false;
  if (dirty.lobby) setTimeout(schedule, 850);
}
function notify(uid, msg) { for (const c of clients) if (c.uid === uid) sendTo(c, 'note', { msg }); }
function notifyAdmin(cid, msg) { for (const c of clients) if (c.uid === cid) sendTo(c, 'note', { msg }); }
function stream(req, res, url) {
  const u = userOf(req);
  if (!u) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('Please log in.'); }
  const tid = url.searchParams.get('t');
  const T = tid && db.tables[tid] && db.tables[tid].status === 'open' && sameClub(u, db.tables[tid]) ? db.tables[tid] : null;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const c = { id: ++clientSeq, res, uid: u.id, tid: T ? T.id : null };
  clients.add(c);
  sendTo(c, 'lobby', lobbyFor(u));
  if (T) { sendTo(c, 'table', tableView(T, u)); dirty.tables.add(T.id); schedule(); }
  else if (tid) sendTo(c, 'table', { closed: true, id: tid });
  const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (e) {} }, 20000);
  req.on('close', () => { clearInterval(ka); clients.delete(c); if (c.tid) { dirty.tables.add(c.tid); schedule(); } dirty.admin = true; });
}

/* ================= API ================= */
const GET = {}, POST = {};

const hasAdmin = () => Object.values(db.users).some(u => u.role === 'admin' && !u.disabled);
GET['/api/session'] = ({ user }) => ({ user: user ? pubUser(user) : null, ready: hasAdmin() });
POST['/api/login'] = async ({ req, res, body }) => {
  const name = String(body.username || '').trim().toLowerCase();
  if (!name || !body.password) bad('Enter your username and password.');
  if (locked('u:' + name)) bad('Too many wrong passwords. Try again in 10 minutes.', 429);
  const u = findUser(name);
  const ok = u ? await checkPw(u, String(body.password)) : (await hashPw(String(body.password), 'x'), false);
  if (!ok) { failed('u:' + name); bad('Wrong username or password.', 401); }
  if (u.disabled) bad('This account is disabled. Contact the admin.', 403);
  fails.delete('u:' + name);
  setCookie(req, res, newSession(u), SESSION_MS / 1000);
  return { user: pubUser(u) };
};
POST['/api/logout'] = ({ req, res }) => {
  const tok = cookies(req).sid;
  if (tok) { delete db.sessions[sha(tok)]; save(); }
  setCookie(req, res, '', 0);
  return { ok: true };
};
POST['/api/password'] = async ({ user, body }) => {
  const u = needUser(user);
  if (u.role === 'admin') bad('Admin passwords are set in Railway > Variables.');
  if (!(await checkPw(u, String(body.current || '')))) bad('Your current password is wrong.');
  const pw = validPassword(body.next);
  u.salt = crypto.randomBytes(16).toString('hex'); u.hash = await hashPw(pw, u.salt);
  save();
  return { ok: true };
};
GET['/api/lobby'] = ({ user }) => lobbyFor(needUser(user));
GET['/api/my/ledger'] = ({ user }) => {
  const u = needUser(user);
  return { items: db.ledger.filter(e => e.uid === u.id).slice(-150).reverse().map(e => ({ t: e.t, type: e.type, amount: e.amount, bal: e.bal, note: e.note || '' })) };
};

POST['/api/table/sit'] = ({ user, body }) => {
  const u = needPlayer(user), T = getOpenTable(body.tid, u);
  if (T.closing) bad('This table is closing.');
  const seat = Number(body.seat);
  if (!Number.isInteger(seat) || seat < 0 || seat >= T.cfg.size) bad('Pick a seat.');
  const amount = cents(body.amount, 'buy-in');
  const lim = limits(T, u);
  if (amount < lim.min || amount > lim.max) bad(`Buy in for between ${money(lim.min)} and ${money(lim.max)}.`);
  if (T.state.seats[seat] || seatReserved(T.id, seat)) bad('That seat is taken.');
  if (seatOf(T, u.id) >= 0) bad("You're already seated at this table.");
  if (pendingFor(T.id, u.id)) bad('You already have a request waiting for approval.');
  if (u.wallet < amount) bad(`Your balance is ${money(u.wallet)}. Ask the admin for chips.`);
  if (T.cfg.auth) { createRequest(T, u, 'sit', seat, amount); return { pending: true }; }
  doSit(T, u, seat, amount);
  return { ok: true };
};
POST['/api/table/add'] = ({ user, body }) => {
  const u = needPlayer(user), T = getOpenTable(body.tid, u);
  const amount = cents(body.amount);
  const i = seatOf(T, u.id);
  if (i < 0) bad("You're not seated at this table.");
  if (pendingFor(T.id, u.id)) bad('You already have a request waiting for approval.');
  const lim = limits(T, u), s = T.state.seats[i];
  if (s.stack + amount > lim.max) bad(`You can have at most ${money(lim.max)} on the table.`);
  if (u.wallet < amount) bad(`Your balance is ${money(u.wallet)}. Ask the admin for chips.`);
  if (T.cfg.auth) { createRequest(T, u, 'add', i, amount); return { pending: true }; }
  doAdd(T, u, amount);
  return { ok: true };
};
POST['/api/table/cancel'] = ({ user, body }) => {
  const u = needPlayer(user), T = getOpenTable(body.tid, u), r = pendingFor(T.id, u.id);
  if (r) { delete db.requests[r.id]; dirty.admin = true; dirty.tables.add(T.id); save(); schedule(); }
  return { ok: true };
};
POST['/api/table/act'] = ({ user, body }) => {
  const u = needPlayer(user), T = getOpenTable(body.tid, u), S = T.state;
  const i = seatOf(T, u.id);
  if (i < 0) bad("You're not seated.");
  if (body.hid !== S.h.id) bad('That hand is already over.', 409);
  const a = String(body.a);
  if (!['f', 'k', 'c', 'r'].includes(a)) bad('Unknown action.');
  const amt = a === 'r' ? cents(body.amt, 'amount') : 0;
  if (!E.act(S, deckOf(T), i, a, amt, Date.now(), false)) bad("It's not your turn.", 409);
  changed(T);
  return { ok: true };
};
POST['/api/table/sitout'] = ({ user, body }) => {
  const u = needPlayer(user), T = getOpenTable(body.tid, u), i = seatOf(T, u.id);
  if (i < 0) bad("You're not seated.");
  const s = T.state.seats[i];
  s.so = !!body.on; s.to = 0; s.soAt = s.so ? Date.now() : 0;
  E.log(T.state, s.so ? `${s.nick} sits out` : `${s.nick} is back`);
  changed(T);
  return { ok: true };
};
POST['/api/table/leave'] = ({ user, body }) => {
  const u = needPlayer(user), T = getOpenTable(body.tid, u), i = seatOf(T, u.id);
  const r = pendingFor(T.id, u.id);
  if (r) delete db.requests[r.id];
  if (i < 0) { changed(T); return { ok: true }; }
  const s = T.state.seats[i];
  E.log(T.state, `${s.nick} leaves the table`);
  E.leave(T.state, deckOf(T), i, Date.now());
  changed(T);
  return { ok: true, later: !!(T.state.seats[i] && T.state.seats[i].lv) };
};

/* ---- Admin ---- */
GET['/api/admin/overview'] = ({ user }) => overview(needAdmin(user));
GET['/api/admin/ledger'] = ({ user, url }) => {
  const admin = needAdmin(user);
  const uid = url.searchParams.get('uid'), type = url.searchParams.get('type');
  let items = db.ledger.filter(e => e.club === admin.id);
  if (uid) items = items.filter(e => e.uid === uid);
  if (type) items = items.filter(e => e.type === type);
  return { items: items.slice(-300).reverse() };
};
POST['/api/admin/users'] = async ({ user, body }) => {
  const admin = needAdmin(user);
  const amt = body.chips ? cents(body.chips) : 0;
  const u = await createUser(body.username, body.password, 'player');
  u.club = admin.id;
  if (amt) {
    club(admin.id).deposits += amt;
    move(u, amt, 'deposit', { by: admin.username, note: 'Opening balance' });
  }
  dirty.admin = true; schedule();
  return { user: pubUser(u) };
};
POST['/api/admin/users/password'] = async ({ user, body }) => {
  const u = myPlayer(needAdmin(user), body.uid);
  const pw = validPassword(body.password);
  u.salt = crypto.randomBytes(16).toString('hex'); u.hash = await hashPw(pw, u.salt);
  killSessions(u.id);
  return { ok: true };
};
POST['/api/admin/users/disable'] = ({ user, body }) => {
  const u = myPlayer(needAdmin(user), body.uid);
  u.disabled = !!body.disabled;
  if (u.disabled) {
    killSessions(u.id);
    for (const T of openTables()) { const i = seatOf(T, u.id); if (i >= 0) { E.leave(T.state, deckOf(T), i, Date.now()); changed(T); } }
    for (const r of Object.values(db.requests)) if (r.uid === u.id) delete db.requests[r.id];
  }
  dirty.admin = true; save(); schedule();
  return { ok: true };
};
POST['/api/admin/users/delete'] = ({ user, body }) => {
  const admin = needAdmin(user), u = myPlayer(admin, body.uid);
  // Take them off every table first. If they're in a hand, they stand up when it ends.
  for (const T of openTables()) { const i = seatOf(T, u.id); if (i >= 0) { E.leave(T.state, deckOf(T), i, Date.now()); changed(T); } }
  for (const r of Object.values(db.requests)) if (r.uid === u.id) delete db.requests[r.id];
  if (openTables().some(T => seatOf(T, u.id) >= 0)) {
    killSessions(u.id); u.disabled = true; dirty.admin = true; save(); schedule();
    bad(`${u.username} is in a hand right now. They stand up when it ends, then tap Delete again.`, 409);
  }
  // Chips left in their balance are recorded as withdrawn, so the books still add up.
  const withdrawn = u.wallet;
  if (withdrawn > 0) { club(admin.id).withdrawals += withdrawn; move(u, -withdrawn, 'withdraw', { by: admin.username, note: 'Account deleted' }); }
  killSessions(u.id);
  for (const T of Object.values(db.tables)) if (T.lefts) delete T.lefts[u.id];
  delete db.users[u.id];
  dirty.admin = true; save(); schedule();
  return { ok: true, withdrawn };
};
// Player: report a payment sent to one of the club's addresses (wallet button, or a pasted transaction ID).
POST['/api/deposits'] = ({ user, body }) => {
  const u = needPlayer(user), key = String(body.coin || ''), coin = COINS[key];
  if (!coin || !PAY_ADDRESSES[key]) bad('Deposits in that coin are not open.');
  const hash = normHash(coin, body.hash);
  if (!hash) bad(coin.kind === 'evm' ? 'A transaction ID starts with 0x and has 64 characters after it.' : 'A transaction ID has 64 letters and numbers.');
  if (Object.values(db.deposits).some(d => d.hash.toLowerCase() === hash.toLowerCase())) bad('That payment was already sent in.');
  const units = toUnits(body.amount, coin.decimals);
  if (units === null || units <= 0n) bad(`Enter how much ${coin.symbol} you sent.`);
  const now = Date.now(), skew = Number.isFinite(+body.clientNow) && +body.clientNow > 0 ? now - +body.clientNow : 0;
  const sentAt = Number.isFinite(+body.sentAt) && +body.sentAt > 0 ? Math.min(now, +body.sentAt + skew) : now;
  const d = { id: 'd' + newId(), club: u.club, uid: u.id, username: u.username, coin: key, to: PAY_ADDRESSES[key], hash,
    amount: fromUnits(units, coin.decimals), from: String(body.from || '').slice(0, 64).replace(/[^0-9A-Za-z]/g, ''),
    via: body.via === 'wallet' ? 'wallet' : 'manual', t: now, sentAt, status: 'checking', received: '0' };
  db.deposits[d.id] = d;
  notifyAdmin(u.club, `${u.username} sent ${d.amount} ${coin.symbol}. Checking the blockchain…`);
  dirty.admin = true; save(); schedule();
  return { deposit: pubDeposit(d) };
};
GET['/api/deposits/mine'] = ({ user }) => {
  const u = needPlayer(user);
  return { items: Object.values(db.deposits).filter(d => d.uid === u.id).sort((a, b) => b.t - a.t).slice(0, 10).map(pubDeposit) };
};
POST['/api/admin/deposits/credit'] = ({ user, body }) => {
  const admin = needAdmin(user), d = myDeposit(admin, body.id);
  if (d.status === 'credited') bad('Chips were already added for this payment.');
  const u = db.users[d.uid];
  if (!u || u.role !== 'player' || u.club !== admin.id) bad('That player no longer exists.');
  const amt = cents(body.chips), coin = COINS[d.coin];
  club(admin.id).deposits += amt;
  move(u, amt, 'deposit', { by: admin.username, note: `Crypto ${d.status === 'confirmed' ? fromUnits(d.received, coin.decimals) : d.amount} ${coin.symbol}` });
  d.status = 'credited'; d.chips = amt; d.creditedBy = admin.username; d.creditedAt = Date.now();
  notify(u.id, `${money(amt)} chips were added to your balance.`);
  dirty.admin = true; save(); schedule();
  return { ok: true };
};
POST['/api/admin/deposits/dismiss'] = ({ user, body }) => {
  const d = myDeposit(needAdmin(user), body.id);
  if (d.status === 'credited') bad('Chips were already added for this payment.');
  d.status = 'dismissed'; dirty.admin = true; save(); schedule();
  return { ok: true };
};
POST['/api/admin/deposits/recheck'] = ({ user, body }) => {
  const d = myDeposit(needAdmin(user), body.id);
  if (d.status === 'credited' || d.status === 'confirmed') bad('This payment is already confirmed.');
  d.status = 'checking'; d.checkedAt = 0; d.error = ''; d.t = Date.now(); d.seenAt = 0; dirty.admin = true; save(); schedule();
  return { ok: true };
};
POST['/api/admin/fees/reset'] = ({ user }) => {
  const admin = needAdmin(user), c = club(admin.id);
  const amount = c.rake.total - c.feeBase;
  c.resets.push({ t: Date.now(), amount, by: admin.username });
  if (c.resets.length > 200) c.resets.splice(0, c.resets.length - 200);
  c.feeBase = c.rake.total; c.rake.byDay = {}; c.rake.recent = [];
  for (const T of Object.values(db.tables)) if (T.club === admin.id) db.rake.byTable[T.id] = 0;
  dirty.admin = true; save(); schedule();
  return { ok: true, amount };
};
POST['/api/admin/transfer'] = ({ user, body }) => {
  const admin = needAdmin(user), u = myPlayer(admin, body.uid);
  const amt = cents(body.amount);
  club(admin.id).deposits += amt;
  move(u, amt, 'deposit', { by: admin.username, note: String(body.note || '').slice(0, 80) });
  notify(u.id, `You received ${money(amt)} chips.`);
  return { ok: true, wallet: u.wallet };
};
POST['/api/admin/withdraw'] = ({ user, body }) => {
  const admin = needAdmin(user), u = myPlayer(admin, body.uid);
  const amt = cents(body.amount);
  if (amt > u.wallet) bad(`${u.username} only has ${money(u.wallet)} in their balance. Chips on a table must be cashed out first.`);
  club(admin.id).withdrawals += amt;
  move(u, -amt, 'withdraw', { by: admin.username, note: String(body.note || '').slice(0, 80) });
  notify(u.id, `${money(amt)} chips were withdrawn from your balance.`);
  return { ok: true, wallet: u.wallet };
};
POST['/api/admin/tables'] = ({ user, body }) => {
  const admin = needAdmin(user);
  const cfg = makeCfg(body);
  const T = { id: 't' + newId(), club: admin.id, cfg, created: Date.now(), endsAt: Date.now() + cfg.hours * 3600e3, status: 'open', closing: false, hands: 0, lefts: {}, state: newState(cfg) };
  E.log(T.state, `Table opened: ${label(T)}, ${cfg.size}-max`);
  db.tables[T.id] = T;
  changed(T);
  return { id: T.id };
};
POST['/api/admin/tables/close'] = ({ user, body }) => {
  const T = getOpenTable(body.tid, needAdmin(user));
  if (E.live(T.state)) { T.closing = true; E.log(T.state, 'The admin is closing the table after this hand.'); changed(T); return { later: true }; }
  closeTable(T, 'The admin closed the table. Chips went back to balances.');
  return { ok: true };
};
POST['/api/admin/requests/decide'] = ({ user, body }) => {
  const admin = needAdmin(user);
  const r = db.requests[body.rid];
  if (!r || !db.tables[r.tid] || db.tables[r.tid].club !== admin.id) bad('That request is gone (it was cancelled or expired).', 404);
  delete db.requests[r.id];
  dirty.admin = true; save(); schedule();
  const u = db.users[r.uid], T = db.tables[r.tid];
  if (!body.ok) { notify(r.uid, 'Your buy-in request was declined.'); if (T) { dirty.tables.add(T.id); schedule(); } return { ok: true }; }
  if (!u || !T || T.status !== 'open') bad('That table is closed.');
  try {
    if (r.kind === 'sit') doSit(T, u, r.seat, r.amount); else doAdd(T, u, r.amount);
  } catch (e) {
    notify(r.uid, `Your buy-in couldn't go through: ${e.message}`);
    dirty.tables.add(T.id); schedule();
    throw e;
  }
  notify(r.uid, `Approved: ${money(r.amount)} chips. Good luck!`);
  return { ok: true };
};

/* ================= HTTP plumbing ================= */
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  // Install-as-app files (home screen icon, app name, offline screen).
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'], '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/poker-192.png': ['poker-192.png', 'image/png', true], '/poker-512.png': ['poker-512.png', 'image/png', true], '/poker-maskable-512.png': ['poker-maskable-512.png', 'image/png', true],
  '/poker-touch-180.png': ['poker-touch-180.png', 'image/png', true], '/poker-64.png': ['poker-64.png', 'image/png', true],
  // Fixed paths some phones and browsers ask for on their own.
  '/apple-touch-icon.png': ['poker-touch-180.png', 'image/png'], '/apple-touch-icon-precomposed.png': ['poker-touch-180.png', 'image/png'], '/favicon.ico': ['poker-64.png', 'image/png'],
  // QR codes of the payment addresses (each file says which address it holds in its <desc>)
  '/qr-evm.svg': ['qr-evm.svg', 'image/svg+xml', true], '/qr-btc.svg': ['qr-btc.svg', 'image/svg+xml', true]
};
function secHeaders(res) {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', ch => { size += ch.length; if (size > 64 * 1024) { reject(new HttpError(413, 'Request too large.')); req.destroy(); } else chunks.push(ch); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new HttpError(400, 'Bad request.')); } });
    req.on('error', reject);
  });
}
const server = http.createServer(async (req, res) => {
  secHeaders(res);
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/api/stream') return stream(req, res, url);
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type, longCache] = STATIC[url.pathname];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': longCache ? 'public, max-age=604800' : 'no-cache' });
      return res.end(fs.readFileSync(path.join(PUBLIC, file)));
    }
    if (req.method === 'GET' && url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    const user = userOf(req);
    if (req.method === 'GET' && GET[url.pathname]) return send(res, 200, await GET[url.pathname]({ req, res, url, user }));
    if (req.method === 'POST' && POST[url.pathname]) {
      // CSRF protection: JSON only, same origin only.
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) bad('Unsupported request.', 415);
      if (req.headers.origin) { let ok = false; try { ok = new URL(req.headers.origin).host === req.headers.host; } catch (e) {} if (!ok) bad('Cross-site request blocked.', 403); }
      const body = await readJson(req);
      return send(res, 200, await POST[url.pathname]({ req, res, url, user, body: body && typeof body === 'object' ? body : {} }));
    }
    send(res, 404, { error: 'Not found.' });
  } catch (e) {
    if (e instanceof HttpError) send(res, e.status, { error: e.message });
    else { console.error(e); send(res, 500, { error: 'Something went wrong on the server.' }); }
  }
});

/* ================= Start ================= */
// Admin accounts come only from Railway variables: ADMIN_USERNAME / ADMIN_PASSWORD,
// plus ADMIN2_USERNAME / ADMIN2_PASSWORD ... up to ADMIN5_. There is no setup page,
// so nobody can make themselves admin from the website.
const ADMIN_VARS = [['ADMIN_USERNAME', 'ADMIN_PASSWORD'], ...[2, 3, 4, 5].map(i => [`ADMIN${i}_USERNAME`, `ADMIN${i}_PASSWORD`])];
async function ensureAdmins() {
  const keep = new Set(); let problems = 0, listed = 0;
  for (const [nv, pv] of ADMIN_VARS) {
    const name = String(process.env[nv] || '').trim(), pw = String(process.env[pv] || '');
    if (!name && !pw) continue;
    listed++;
    const fail = msg => { problems++; console.error(`ADMIN PROBLEM (${nv}): ${msg}`); };
    if (!name || !pw) { fail(`set both ${nv} and ${pv}.`); continue; }
    try { validUsername(name); validPassword(pw); } catch (e) { fail(e.message); continue; }
    let u = findUser(name);
    if (u && keep.has(u.id)) { fail(`"${name}" is already used by another admin variable.`); continue; }
    if (u && u.role !== 'admin') { fail(`"${name}" is already a player's username. Use a different one.`); continue; }
    if (!u) { u = await createUser(name, pw, 'admin'); console.log(`Admin account "${name}" created.`); }
    else if (u.disabled || !(await checkPw(u, pw))) {
      // Changing a password variable in Railway changes that admin's password on the next deploy.
      u.salt = crypto.randomBytes(16).toString('hex'); u.hash = await hashPw(pw, u.salt); u.disabled = false;
      killSessions(u.id);
      console.log(`Admin "${u.username}" password set from Railway variables.`);
    }
    keep.add(u.id);
  }
  if (!listed && !hasAdmin()) console.error('NO ADMIN: add ADMIN_USERNAME and ADMIN_PASSWORD in Railway > Variables, then redeploy.');
  // Admins that are no longer in the variables are switched off (only when every variable was valid).
  if (listed && !problems) {
    for (const o of Object.values(db.users)) {
      if (o.role === 'admin' && !keep.has(o.id) && !o.disabled) { o.disabled = true; killSessions(o.id); console.log(`Admin "${o.username}" switched off: not in the Railway variables.`); }
    }
  }
  flushDb();
}
loadDb();
// Blackjack was removed. Give back any bet left on an unfinished hand, and keep the old
// blackjack house result as one number so the books still add up.
if (db.bj || db.casino) {
  let returned = 0;
  for (const [uid, P] of Object.entries(db.bj || {})) {
    const H = P && P.hand, u = db.users[uid];
    if (u && H && H.phase !== 'done' && H.staked > 0) {
      u.wallet += H.staked; returned += H.staked;
      addLedger({ type: 'blackjack', uid: u.id, username: u.username, amount: 0, bal: u.wallet, note: `Bet ${money(H.staked)} returned · blackjack removed` });
    }
  }
  const cs = db.casino && db.casino.stats;
  db.totals = db.totals || { deposits: 0, withdrawals: 0 };
  db.totals.bjHouse = (db.totals.bjHouse || 0) + (cs ? cs.wagered - cs.paid : 0);
  delete db.bj; delete db.casino;
  console.log(`Blackjack removed.${returned ? ` Returned ${money(returned)} in open bets to players.` : ''}`);
}
function migrateClubs() {
  // Before clubs existed, everything was one club. It becomes the club of the main admin
  // (ADMIN_USERNAME); every other admin starts with an empty club of their own.
  const admins = Object.values(db.users).filter(u => u.role === 'admin');
  const named = findUser(String(process.env.ADMIN_USERNAME || '').trim());
  const main = named && named.role === 'admin' ? named : admins.find(u => !u.disabled) || admins[0];
  if (!main) return;
  let moved = 0;
  for (const u of Object.values(db.users)) if (u.role === 'player' && !u.club) { u.club = main.id; moved++; }
  for (const T of Object.values(db.tables)) if (!T.club) T.club = main.id;
  for (const e of db.ledger) if (!e.club) { const u = db.users[e.uid]; e.club = (u && clubOf(u)) || main.id; }
  if (db.totals || 'total' in db.rake) {
    const c = club(main.id), r = db.rake, t = db.totals || {};
    c.deposits += t.deposits || 0; c.withdrawals += t.withdrawals || 0; c.bjHouse += t.bjHouse || 0;
    c.rake.total += r.total || 0; Object.assign(c.rake.byDay, r.byDay || {}); c.rake.recent = (r.recent || []).concat(c.rake.recent);
    db.rake = { byTable: r.byTable || {} };
    delete db.totals;
    console.log(`Existing players, tables and fees are now ${main.username}'s club.`);
  } else if (moved) console.log(`${moved} player(s) added to ${main.username}'s club.`);
}
function restartTables() {
  for (const T of openTables()) {
    T.lefts = T.lefts || {};
    if (E.live(T.state)) E.voidHand(T.state, 'The server restarted. The hand was cancelled and bets returned.');
    T.state.h.next = 0;
    changed(T);
  }
  for (const [k, s] of Object.entries(db.sessions)) if (s.exp < Date.now()) delete db.sessions[k];
  flushDb();
}
function startTicking() {
  setInterval(() => { checkDeposits().catch(e => console.error('deposits', e)); }, 2000);
  setInterval(() => {
  const now = Date.now();
  for (const T of openTables()) {
    const S = T.state, P = deckOf(T);
    let ch = false;
    if (!T.closing && now >= T.endsAt) { T.closing = true; E.log(S, 'Game length reached. This is the last hand.'); ch = true; }
    if (T.closing && !E.live(S)) { closeTable(T, "Table closed. Chips went back to players' balances."); continue; }
    try { if (E.tick(S, P, now, () => beforeStart(T))) ch = true; }
    catch (e) { console.error('tick', T.id, e); E.voidHand(S, 'Something went wrong. The hand was cancelled and bets returned.'); ch = true; }
    for (let i = 0; i < S.seats.length; i++) {
      const s = S.seats[i];
      if (!s) continue;
      const idle = s.so || s.stack === 0, busy = E.live(S) && (E.inHand(s) || s.tot > 0);
      if (idle && !busy) {
        if (!s.soAt) s.soAt = now;
        else if (now - s.soAt > IDLE_STAND_MS) { E.log(S, `${s.nick} was stood up after sitting out`); E.leave(S, P, i, now); ch = true; }
      } else if (!idle) s.soAt = 0;
    }
    if (ch) changed(T);
  }
  for (const r of Object.values(db.requests)) {
    if (now - r.t > REQUEST_MS) { delete db.requests[r.id]; notify(r.uid, 'Your buy-in request expired. Try again.'); dirty.admin = true; dirty.tables.add(r.tid); save(); schedule(); }
  }
}, 250); }

process.on('SIGTERM', () => { flushDb(); process.exit(0); });
process.on('SIGINT', () => { flushDb(); process.exit(0); });
if (process.env.RAILWAY_ENVIRONMENT && !process.env.DATA_DIR && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  console.warn('WARNING: no volume attached. Players and balances will be lost on every restart. Attach a volume to this service.');
}
ensureAdmins().then(() => {
  migrateClubs(); restartTables(); startTicking();
  server.listen(PORT, () => console.log(`Poker is running on port ${PORT}, saving data in ${DATA_DIR}`));
})
  .catch(e => { console.error('Admin account problem:', e.message); process.exit(1); });
