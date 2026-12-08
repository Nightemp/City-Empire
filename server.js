import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'change-me';
const APP_URL = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || '';
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';      // оплата деньгами (на внешней странице)
const STRIPE_WH = process.env.STRIPE_WEBHOOK_SECRET || '';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'db.json');
const DEV = !BOT_TOKEN; // без токена бота — тестовый режим
const DAY_MS = 10 * 60 * 1000; // игровой "день" = 10 минут
const GRID = 8;                // посёлок 8x8 клеток
const CELLS = GRID * GRID;
const MAX_LEVEL = 10;
const ROAD_COST = 100;         // цена одной клетки дороги
const STARTER_COINS = 15000;   // бесплатный стартовый набор

// ---------- КОНФИГ ИГРЫ ----------
const TYPES = {
  shop_food:    { cat: 'Магазины', name: 'Продуктовый магазин', cost: 3000,  base: 1200, up: 5000,  build: 20, color: '#ff9f43', h: 1.6 },
  shop_clothes: { cat: 'Магазины', name: 'Магазин одежды',      cost: 5000,  base: 2000, up: 8000,  build: 30, color: '#e84393', h: 1.8 },
  house:        { cat: 'Жилые',    name: 'Жилой дом',           cost: 2500,  base: 700,  up: 4000,  build: 15, color: '#74b9ff', h: 2.4 },
  tower:        { cat: 'Жилые',    name: 'Небоскрёб',           cost: 12000, base: 4500, up: 15000, build: 60, color: '#a29bfe', h: 4.5 },
  cafe:         { cat: 'Сервис',   name: 'Кафе',                cost: 4000,  base: 1500, up: 6000,  build: 25, color: '#fdcb6e', h: 1.4 },
};
const PACKS = [
  // stars — цена в Telegram Stars, cents — цена деньгами в центах USD (поменяй под себя)
  { id: 'p100',  stars: 100,  cents: 199,  crystals: 30 },
  { id: 'p250',  stars: 250,  cents: 499,  crystals: 75 },
  { id: 'p500',  stars: 500,  cents: 999,  crystals: 150 },
  { id: 'p1000', stars: 1000, cents: 1999, crystals: 300 },
];
const EXCHANGE = [
  { id: 'e30',  crystals: 30,  coins: 30000 },
  { id: 'e75',  crystals: 75,  coins: 80000 },
  { id: 'e150', crystals: 150, coins: 180000 },
  { id: 'e300', crystals: 300, coins: 450000 },
];
const income = (type, lvl) => Math.round((TYPES[type].base * (1 + (lvl - 1) * 0.667)) / 10) * 10;

// соседи клетки (вверх/вниз/влево/вправо)
function neighbors(i) {
  const x = i % GRID, z = Math.floor(i / GRID), r = [];
  if (x > 0) r.push(i - 1);
  if (x < GRID - 1) r.push(i + 1);
  if (z > 0) r.push(i - GRID);
  if (z < GRID - 1) r.push(i + GRID);
  return r;
}

// ---------- БАЗА (простой JSON-файл) ----------
let db = { users: {}, charges: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch {}
const save = () => { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch {} };

function getUser(id) {
  if (!db.users[id]) db.users[id] = { coins: 0, crystals: 0, claimed: false, roads: {}, plots: {}, last: Date.now() };
  const u = db.users[id];
  u.roads ||= {}; u.plots ||= {};
  return u;
}
// экономика работает автоматически: доход копится сам
function tick(u) {
  const now = Date.now();
  let perDay = 0;
  for (const p of Object.values(u.plots)) if (p.readyAt <= now) perDay += income(p.type, p.level);
  u.coins += (perDay * (now - u.last)) / DAY_MS;
  u.last = now;
}
// настоящий онлайн: игрок считается "в сети", если игра слала запрос за последние 30 секунд
const seen = new Map();
const ONLINE_MS = 30 * 1000;
function online() {
  const t = Date.now();
  let n = 0;
  for (const [id, ts] of seen) { if (t - ts > ONLINE_MS) seen.delete(id); else n++; }
  return n;
}

const view = (u) => ({
  online: online(),
  coins: Math.floor(u.coins), crystals: u.crystals, claimed: u.claimed,
  roads: u.roads, plots: u.plots, now: Date.now(),
  cfg: {
    types: TYPES, packs: PACKS, exchange: EXCHANGE, dayMs: DAY_MS, grid: GRID,
    maxLevel: MAX_LEVEL, roadCost: ROAD_COST, starterCoins: STARTER_COINS,
  },
});

// ---------- ПРОВЕРКА TELEGRAM ----------
function auth(req) {
  if (DEV) return 'dev';
  try {
    const p = new URLSearchParams(req.headers['x-init-data'] || '');
    const hash = p.get('hash');
    p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    if (crypto.createHmac('sha256', secret).update(str).digest('hex') !== hash) return null;
    return String(JSON.parse(p.get('user')).id);
  } catch { return null; }
}
const tgApi = (method, body) =>
  fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then((r) => r.json());

// ---------- API ----------
const app = express();

// выдача кристаллов после оплаты (одна и та же оплата не засчитается дважды)
function grant(uid, pack, chargeId) {
  if (db.charges[chargeId]) return;
  db.charges[chargeId] = 1;
  const u = getUser(uid);
  tick(u);
  u.crystals += pack.crystals;
  save();
}

// вебхук оплаты деньгами (Stripe) — ДО express.json(), нужно «сырое» тело
app.post('/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  try {
    const sig = Object.fromEntries((req.headers['stripe-signature'] || '').split(',').map((s) => s.split('=')));
    const expected = crypto.createHmac('sha256', STRIPE_WH).update(`${sig.t}.${req.body.toString('utf8')}`).digest('hex');
    const a = Buffer.from(sig.v1 || ''), b = Buffer.from(expected);
    if (!STRIPE_WH || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(400);
    const ev = JSON.parse(req.body.toString('utf8'));
    if (ev.type === 'checkout.session.completed' && ev.data.object.payment_status === 'paid') {
      const s = ev.data.object;
      const [uid, packId] = String(s.client_reference_id).split(':');
      const pack = PACKS.find((x) => x.id === packId);
      if (pack) grant(uid, pack, s.id);
    }
    res.sendStatus(200);
  } catch { res.sendStatus(400); }
});

app.use(express.json());
// three.js отдаём со своего сервера, чтобы не зависеть от внешних CDN
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules/three/build')));
app.use(express.static(path.join(__dirname, 'public')));

const route = (fn) => async (req, res) => {
  const id = auth(req);
  if (!id) return res.status(401).json({ error: 'Ошибка авторизации' });
  seen.set(id, Date.now());
  const u = getUser(id);
  tick(u);
  const r = await fn(u, req.body || {}, id);
  save();
  res.json(r || view(u));
};

app.get('/api/state', route((u) => view(u)));

// бесплатный стартовый набор (один раз)
app.post('/api/claim', route((u) => {
  if (u.claimed) return { error: 'Набор уже получен' };
  u.claimed = true;
  u.coins += STARTER_COINS;
  return view(u);
}));

// покупка дорог: игрок сам отмечает клетки
app.post('/api/roads', route((u, { cells }) => {
  if (!Array.isArray(cells) || !cells.length) return { error: 'Выберите клетки' };
  const set = [...new Set(cells)];
  for (const c of set) {
    if (!Number.isInteger(c) || c < 0 || c >= CELLS) return { error: 'Неверные данные' };
    if (u.roads[c] || u.plots[c]) return { error: 'Клетка занята' };
  }
  const cost = set.length * ROAD_COST;
  if (u.coins < cost) return { error: 'Не хватает монет' };
  u.coins -= cost;
  set.forEach((c) => (u.roads[c] = 1));
  return view(u);
}));

app.post('/api/build', route((u, { plot, type }) => {
  const t = TYPES[type];
  if (!t || !Number.isInteger(plot) || plot < 0 || plot >= CELLS) return { error: 'Неверные данные' };
  if (u.plots[plot] || u.roads[plot]) return { error: 'Участок занят' };
  if (!neighbors(plot).some((n) => u.roads[n])) return { error: 'Нужна дорога рядом' };
  if (u.coins < t.cost) return { error: 'Не хватает монет' };
  u.coins -= t.cost;
  u.plots[plot] = { type, level: 1, readyAt: Date.now() + t.build * 1000 };
  return view(u);
}));

app.post('/api/upgrade', route((u, { plot }) => {
  const p = u.plots[plot];
  if (!p) return { error: 'Здания нет' };
  if (p.readyAt > Date.now()) return { error: 'Ещё строится' };
  if (p.level >= MAX_LEVEL) return { error: 'Максимальный уровень' };
  const cost = TYPES[p.type].up * p.level;
  if (u.coins < cost) return { error: 'Не хватает монет' };
  u.coins -= cost;
  p.level += 1;
  return view(u);
}));

app.post('/api/exchange', route((u, { pack }) => {
  const e = EXCHANGE.find((x) => x.id === pack);
  if (!e) return { error: 'Неверный пакет' };
  if (u.crystals < e.crystals) return { error: 'Не хватает кристаллов' };
  u.crystals -= e.crystals;
  u.coins += e.coins;
  return view(u);
}));

// покупка кристаллов только за Telegram Stars (XTR)
app.post('/api/invoice', route(async (u, { pack }, id) => {
  const p = PACKS.find((x) => x.id === pack);
  if (!p) return { error: 'Неверный пакет' };
  if (DEV) { u.crystals += p.crystals; return { dev: true, ...view(u) }; }
  const r = await tgApi('createInvoiceLink', {
    title: `${p.crystals} кристаллов`,
    description: 'Пакет кристаллов для CITY EMPIRE',
    payload: `${id}:${p.id}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `${p.crystals} кристаллов`, amount: p.stars }],
  });
  if (!r.ok) return { error: 'Не удалось создать счёт' };
  return { link: r.result };
}));

// покупка кристаллов за деньги: ссылка на внешнюю страницу оплаты (открывается в браузере, не внутри Telegram)
app.post('/api/checkout', route(async (u, { pack }, id) => {
  const p = PACKS.find((x) => x.id === pack);
  if (!p) return { error: 'Неверный пакет' };
  if (DEV) { u.crystals += p.crystals; return { dev: true, ...view(u) }; }
  if (!STRIPE_KEY || !APP_URL) return { error: 'Оплата деньгами не настроена' };
  const body = new URLSearchParams({
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(p.cents),
    'line_items[0][price_data][product_data][name]': `${p.crystals} кристаллов CITY EMPIRE`,
    client_reference_id: `${id}:${p.id}`,
    success_url: `${APP_URL}/thanks.html`,
    cancel_url: `${APP_URL}/thanks.html?cancel=1`,
  });
  try {
    const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${STRIPE_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    }).then((x) => x.json());
    if (!r.url) return { error: 'Не удалось создать оплату' };
    return { url: r.url };
  } catch { return { error: 'Платёжная система недоступна' }; }
}));

// вебхук бота: оплата Stars → сервер выдаёт кристаллы
app.post(`/tg/${WEBHOOK_SECRET}`, async (req, res) => {
  res.sendStatus(200);
  const up = req.body || {};
  try {
    if (up.pre_checkout_query) {
      await tgApi('answerPreCheckoutQuery', { pre_checkout_query_id: up.pre_checkout_query.id, ok: true });
    }
    const m = up.message;
    if (m?.text === '/start' && APP_URL) {
      await tgApi('sendMessage', {
        chat_id: m.chat.id, text: '🏙 CITY EMPIRE — построй свой посёлок!',
        reply_markup: { inline_keyboard: [[{ text: '▶ Играть', web_app: { url: APP_URL } }]] },
      });
    }
    const sp = m?.successful_payment;
    if (sp) {
      const [uid, packId] = sp.invoice_payload.split(':');
      const pack = PACKS.find((x) => x.id === packId);
      const cid = sp.telegram_payment_charge_id;
      if (pack && !db.charges[cid]) {
        db.charges[cid] = 1;
        const u = getUser(uid);
        tick(u);
        u.crystals += pack.crystals;
        save();
      }
    }
  } catch (e) { console.error(e); }
});

app.listen(process.env.PORT || 3000, () => console.log('CITY EMPIRE запущен', DEV ? '(DEV-режим)' : ''));