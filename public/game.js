import * as THREE from 'three';

const tg = window.Telegram?.WebApp;
if (tg) { tg.ready(); tg.expand(); tg.disableVerticalSwipes?.(); }

const $ = (id) => document.getElementById(id);
const fmt = (n) => Math.floor(n).toLocaleString('ru-RU');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const N = 8, TILE = 3;                 // посёлок 8x8 клеток
let S = null, cfg = null, offset = 0;
let mode = 'idle';                     // idle | road | place
let pickType = null, pick = null, selected = null, sheetKind = null;
const marked = new Set();              // клетки, отмеченные под дорогу

const now = () => Date.now() + offset;
const income = (type, lvl) => Math.round((cfg.types[type].base * (1 + (lvl - 1) * 0.667)) / 10) * 10;

async function api(path, body) {
  try {
    const r = await fetch('/api/' + path, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Init-Data': tg?.initData || '' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return await r.json();
  } catch { return { error: 'Нет связи с сервером' }; }
}
function toast(t) {
  const el = $('toast'); el.textContent = t; el.style.opacity = 1;
  clearTimeout(toast.t); toast.t = setTimeout(() => (el.style.opacity = 0), 1800);
}
function apply(r) {
  if (r.error) return toast(r.error), false;
  S = r; cfg = r.cfg; offset = r.now - Date.now();
  syncWorld(); updateTop();
  if (sheetKind === 'info') renderInfo();
  if (sheetKind === 'menu') renderMenu();
  return true;
}
// --- понятное сообщение на экране, если игра не загрузилась ---
let loadMsg = '';
function banner(msg) {
  let b = $('banner');
  if (!b) {
    b = document.createElement('div'); b.id = 'banner';
    b.style.cssText = 'position:fixed;left:12px;right:12px;top:90px;background:#c0392b;color:#fff;padding:14px;border-radius:14px;z-index:50;font-weight:700;line-height:1.35';
    document.body.appendChild(b);
  }
  b.textContent = msg; b.style.display = 'block';
}
const hideBanner = () => { const b = $('banner'); if (b) b.style.display = 'none'; };
const ready = () => {
  if (S) return true;
  banner(loadMsg || 'Игра ещё не загрузилась. Подождите пару секунд и нажмите снова.');
  return false;
};
addEventListener('error', (e) => banner('Ошибка: ' + (e.message || 'неизвестная')));
addEventListener('unhandledrejection', (e) => banner('Ошибка: ' + (e.reason?.message || e.reason)));

async function refresh() {
  const first = !S;
  const r = await api('state');
  if (r.error) {
    if (first) {
      loadMsg = r.error === 'Ошибка авторизации'
        ? 'Откройте игру через бота в Telegram (кнопка «Играть» или меню бота). По обычной ссылке в браузере она не запустится.'
        : r.error;
      banner(loadMsg);
    }
    return false;
  }
  hideBanner();
  const ok = apply(r);
  if (first && ok && !S.claimed) openStarter();
  return ok;
}

/* ================= ГЕОМЕТРИЯ КЛЕТОК ================= */
const cellPos = (i) => new THREE.Vector3(((i % N) - (N - 1) / 2) * TILE, 0, (Math.floor(i / N) - (N - 1) / 2) * TILE);
function neighbors(i) {
  const x = i % N, z = Math.floor(i / N), r = [];
  if (x > 0) r.push(i - 1);
  if (x < N - 1) r.push(i + 1);
  if (z > 0) r.push(i - N);
  if (z < N - 1) r.push(i + N);
  return r;
}
const isFree = (i) => !S.plots[i] && !S.roads[i];
const canBuild = (i) => isFree(i) && neighbors(i).some((n) => S.roads[n]);

/* ================= 3D СЦЕНА ================= */
const cv = $('c');
const renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9bd7ff);
scene.fog = new THREE.Fog(0x9bd7ff, 45, 100);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
scene.add(new THREE.HemisphereLight(0xffffff, 0x88aa88, 0.9));
const sun = new THREE.DirectionalLight(0xffffff, 0.8);
sun.position.set(10, 20, 8); scene.add(sun);

// внешняя земля и сам посёлок
const outer = new THREE.Mesh(new THREE.PlaneGeometry(120, 120), new THREE.MeshLambertMaterial({ color: 0x5e9e63 }));
outer.rotation.x = -Math.PI / 2; outer.position.y = -0.05; scene.add(outer);
const village = new THREE.Mesh(new THREE.PlaneGeometry(N * TILE, N * TILE), new THREE.MeshLambertMaterial({ color: 0x9bdc8f }));
village.rotation.x = -Math.PI / 2; scene.add(village);
const border = new THREE.Mesh(new THREE.BoxGeometry(N * TILE + 0.6, 0.2, N * TILE + 0.6), new THREE.MeshLambertMaterial({ color: 0x8a6d4b }));
border.position.y = -0.11; scene.add(border);

const unit = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
const tileGeo = new THREE.PlaneGeometry(TILE - 0.2, TILE - 0.2).rotateX(-Math.PI / 2);
const pickables = [], tiles = [], roadMeshes = {}, buildings = {};

for (let i = 0; i < N * N; i++) {
  const p = cellPos(i);
  const tile = new THREE.Mesh(tileGeo, new THREE.MeshBasicMaterial({ color: 0x2bff88, transparent: true, opacity: 0, depthWrite: false }));
  tile.position.set(p.x, 0.08, p.z); tile.userData.plot = i;
  scene.add(tile); tiles.push(tile); pickables.push(tile);
}
const ghost = new THREE.Mesh(unit, new THREE.MeshLambertMaterial({ color: 0xffffff, transparent: true, opacity: 0.65 }));
ghost.visible = false; scene.add(ghost);

// подсветка клеток зависит от режима
function showTiles() {
  tiles.forEach((t, i) => {
    let o = 0, c = 0x2bff88;
    if (S) {
      if (mode === 'road' && isFree(i)) { o = marked.has(i) ? 0.85 : 0.35; c = marked.has(i) ? 0xffa500 : 0x2bff88; }
      if (mode === 'place' && canBuild(i)) { o = i === pick ? 0.85 : 0.45; c = i === pick ? 0xffffff : 0x2bff88; }
    }
    t.material.opacity = o; t.material.color.set(c);
  });
}

const roadMat = new THREE.MeshLambertMaterial({ color: 0x3f444d });
const stripeMat = new THREE.MeshLambertMaterial({ color: 0xe8e8e8 });
function makeRoad(i) {
  const g = new THREE.Group(), p = cellPos(i);
  const slab = new THREE.Mesh(unit, roadMat); slab.scale.set(TILE, 0.06, TILE);
  const stripe = new THREE.Mesh(unit, stripeMat); stripe.scale.set(0.18, 0.07, 0.8); stripe.position.y = 0.01;
  g.add(slab, stripe); g.position.copy(p); g.position.y = 0.01; scene.add(g);
  return g;
}

function makeBuilding(i, p) {
  const t = cfg.types[p.type];
  const g = new THREE.Group(); g.position.copy(cellPos(i));
  const H = t.h + (p.level - 1) * 0.5;
  const body = new THREE.Mesh(unit, new THREE.MeshLambertMaterial({ color: t.color })); body.userData.plot = i;
  const roof = new THREE.Mesh(unit, new THREE.MeshLambertMaterial({ color: 0x3d3d4a })); roof.userData.plot = i;
  const cons = new THREE.Group();   // строительная площадка: забор + кран
  const fenceM = new THREE.MeshLambertMaterial({ color: 0xf5a623 });
  [[0, 1.3, 2.7, .08], [0, -1.3, 2.7, .08], [1.3, 0, .08, 2.7], [-1.3, 0, .08, 2.7]].forEach(([x, z, w, d]) => {
    const f = new THREE.Mesh(unit, fenceM); f.position.set(x, 0, z); f.scale.set(w, 0.5, d); cons.add(f);
  });
  const crane = new THREE.Group();
  const yel = new THREE.MeshLambertMaterial({ color: 0xffd400 });
  const mast = new THREE.Mesh(unit, yel); mast.scale.set(0.15, 2.6, 0.15);
  const arm = new THREE.Mesh(unit, yel); arm.position.set(0.6, 2.6, 0); arm.scale.set(1.8, 0.12, 0.12);
  crane.add(mast, arm); crane.position.set(0.8, 0, 0.8); cons.add(crane);
  g.add(body, roof, cons); scene.add(g); pickables.push(body, roof);
  return { g, body, roof, cons, crane, H, readyAt: p.readyAt, build: t.build * 1000, sig: p.type + ':' + p.level };
}

function syncWorld() {
  for (const i of Object.keys(S.roads)) if (!roadMeshes[i]) roadMeshes[i] = makeRoad(+i);
  for (const i of Object.keys(S.plots)) {
    const p = S.plots[i], b = buildings[i], sig = p.type + ':' + p.level;
    if (b && b.sig === sig) { b.readyAt = p.readyAt; continue; }
    if (b) { scene.remove(b.g); [b.body, b.roof].forEach((m) => pickables.splice(pickables.indexOf(m), 1)); }
    buildings[i] = makeBuilding(+i, p);
  }
  showTiles();
}

/* ================= КАМЕРА ================= */
let theta = 0.6, phi = 0.95, radius = 24;
function cam() {
  camera.position.set(radius * Math.cos(phi) * Math.sin(theta), radius * Math.sin(phi), radius * Math.cos(phi) * Math.cos(theta));
  camera.lookAt(0, 0, 0);
}
function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
}
addEventListener('resize', resize); resize(); cam();

const ptrs = new Map(); let moved = 0, lastD = 0;
const dist = () => { const a = [...ptrs.values()]; return a.length < 2 ? 0 : Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); };
cv.addEventListener('pointerdown', (e) => {
  cv.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.clientX, e.clientY]);
  if (ptrs.size === 1) moved = 0;
  lastD = dist();
});
cv.addEventListener('pointermove', (e) => {
  const o = ptrs.get(e.pointerId); if (!o) return;
  const n = [e.clientX, e.clientY]; ptrs.set(e.pointerId, n);
  if (ptrs.size === 1) {
    theta -= (n[0] - o[0]) * 0.008;
    phi = clamp(phi + (n[1] - o[1]) * 0.005, 0.5, 1.3);
    moved += Math.abs(n[0] - o[0]) + Math.abs(n[1] - o[1]);
  } else if (ptrs.size === 2) {
    const d = dist(); if (lastD) radius = clamp(radius * (lastD / d), 10, 40);
    lastD = d; moved += 10;
  }
  cam();
});
cv.addEventListener('pointerup', (e) => {
  if (ptrs.size === 1 && moved < 8) tap(e.clientX, e.clientY);
  ptrs.delete(e.pointerId);
});
cv.addEventListener('pointercancel', (e) => ptrs.delete(e.pointerId));
cv.addEventListener('wheel', (e) => { radius = clamp(radius + e.deltaY * 0.02, 10, 40); cam(); });

const ray = new THREE.Raycaster();
function tap(x, y) {
  if (!S) return;
  ray.setFromCamera(new THREE.Vector2((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1), camera);
  const hit = ray.intersectObjects(pickables, false)[0];
  const i = hit ? hit.object.userData.plot : null;

  if (mode === 'road') {                       // отмечаем / снимаем отметку
    if (i == null) return;
    if (!isFree(i)) return toast('Клетка занята');
    marked.has(i) ? marked.delete(i) : marked.add(i);
    showTiles(); showConfirm(); return;
  }
  if (mode === 'place') {                      // выбираем участок у дороги
    if (i == null) return;
    if (!isFree(i)) return toast('Участок занят');
    if (!canBuild(i)) return toast('Нужна дорога рядом');
    pick = i; showTiles(); showConfirm(); return;
  }
  if (i != null && S.plots[i]) { selected = i; sheetKind = 'info'; renderInfo(); }
  else closeSheet();
}

/* ================= ЦИКЛ ================= */
function loop(t) {
  requestAnimationFrame(loop);
  if (S) {
    for (const b of Object.values(buildings)) {
      const prog = clamp(1 - (b.readyAt - now()) / b.build, 0.04, 1);
      b.body.scale.set(2.2, b.H * prog, 2.2);
      b.roof.position.y = b.H * prog; b.roof.scale.set(2.4, 0.15, 2.4);
      b.cons.visible = prog < 1;
      b.crane.rotation.y = t / 700;
    }
  }
  renderer.render(scene, camera);
}
requestAnimationFrame(loop);

/* ================= ИНТЕРФЕЙС ================= */
function updateTop() {
  $('coins').textContent = '₵ ' + fmt(S.coins);
  $('gems').textContent = '◆ ' + fmt(S.crystals);
  if ($('online')) $('online').textContent = '🟢 Онлайн: ' + fmt(S.online || 1);
}
function openSheet(html) {
  const s = $('sheet'); s.innerHTML = `<button class="x" id="xBtn">✕</button>` + html;
  s.classList.remove('hidden'); $('xBtn').onclick = closeSheet;
}
function closeSheet() { $('sheet').classList.add('hidden'); sheetKind = null; selected = null; }

// --- бесплатный стартовый набор ---
function openStarter() {
  sheetKind = 'starter';
  openSheet(`<h3>🎁 Бесплатный набор</h3>
    <div class="row"><span>Стартовый капитал</span><b>₵ ${fmt(cfg.starterCoins)}</b></div>
    <p style="margin:12px 0 0;line-height:1.4">Сначала проложи дороги в посёлке, потом купи первый бизнес рядом с ними.</p>
    <button class="act" id="claimBtn">Забрать</button>`);
  $('claimBtn').onclick = async () => { if (apply(await api('claim', {}))) { closeSheet(); toast('Набор получен!'); } };
}

// --- строительство ---
function openCats() {
  if (!ready()) return;
  cancelMode(); closeSheet();
  if (!S.claimed) return openStarter();
  sheetKind = 'cats';
  const cats = [...new Set(Object.values(cfg.types).map((t) => t.cat))];
  openSheet(`<h3>Строительство</h3><div class="list">
    <button id="roadBtn">🛣 Дороги <span>₵ ${fmt(cfg.roadCost)} / клетка</span></button>
    ${cats.map((c) => `<button data-cat="${c}">${c} <span>›</span></button>`).join('')}</div>`);
  $('roadBtn').onclick = startRoads;
  $('sheet').querySelectorAll('[data-cat]').forEach((b) => (b.onclick = () => openItems(b.dataset.cat)));
}
function openItems(cat) {
  sheetKind = 'items';
  const items = Object.entries(cfg.types).filter(([, t]) => t.cat === cat);
  openSheet(`<h3>${cat}</h3><div class="list">${items.map(([k, t]) => `<button data-t="${k}">${t.name} <span>₵ ${fmt(t.cost)}</span></button>`).join('')}</div>`);
  $('sheet').querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => startPlace(b.dataset.t)));
}
function enterMode(hint) {
  closeSheet();
  $('hint').textContent = hint; $('hint').classList.remove('hidden');
  $('bottom').classList.add('hidden');
  showTiles(); showConfirm();
}
function startRoads() { mode = 'road'; marked.clear(); enterMode('Нажимайте на клетки, где пройдёт дорога'); }
function startPlace(type) {
  if (!Object.keys(S.roads).length) return toast('Сначала проложите дороги');
  mode = 'place'; pickType = type; pick = null;
  ghost.material.color.set(cfg.types[type].color);
  enterMode('Выберите участок рядом с дорогой');
}
function showConfirm() {
  const c = $('confirm');
  let label, okId = null;
  if (mode === 'road') {
    const n = marked.size;
    label = `Дорог: ${n} — ₵ ${fmt(n * cfg.roadCost)}`; okId = n ? confirmRoads : null;
  } else {
    const t = cfg.types[pickType];
    label = `${t.name} — ₵ ${fmt(t.cost)}`;
    if (pick != null) {
      ghost.position.copy(cellPos(pick)); ghost.scale.set(2.2, t.h, 2.2); ghost.visible = true; okId = confirmBuild;
    } else ghost.visible = false;
  }
  c.innerHTML = `${label}<div class="btns"><button class="no" id="cNo">Отмена</button><button class="ok" id="cOk" ${okId ? '' : 'disabled'}>${mode === 'road' ? 'Проложить' : 'Построить'}</button></div>`;
  c.classList.remove('hidden');
  $('cNo').onclick = cancelMode;
  if (okId) $('cOk').onclick = okId;
}
async function confirmRoads() {
  if (apply(await api('roads', { cells: [...marked] }))) toast('Дороги проложены');
  cancelMode();
}
async function confirmBuild() {
  if (apply(await api('build', { plot: pick, type: pickType }))) toast('Строители выехали!');
  cancelMode();
}
function cancelMode() {
  mode = 'idle'; pick = null; pickType = null; marked.clear(); ghost.visible = false;
  $('hint').classList.add('hidden'); $('confirm').classList.add('hidden'); $('bottom').classList.remove('hidden');
  if (S) showTiles();
}

// --- окно здания ---
function renderInfo() {
  if (selected == null || !S.plots[selected]) return closeSheet();
  const p = S.plots[selected], t = cfg.types[p.type];
  const done = p.readyAt <= now(), max = p.level >= cfg.maxLevel;
  const cost = t.up * p.level;
  const left = Math.max(0, Math.ceil((p.readyAt - now()) / 1000));
  const rows = [
    ['Статус', done ? '✅ Работает' : `🚧 Строится: ${left} с`],
    ['Уровень', p.level],
    ['Доход', `${fmt(income(p.type, p.level))} ₵ / день`],
    ['Следующий уровень', max ? 'максимум' : `${fmt(income(p.type, p.level + 1))} ₵ / день`],
    ['Работники', done ? 3 + p.level * 2 : 0],
    ['Запасы товаров', done ? Math.min(100, 60 + p.level * 4) + '%' : '—'],
    ['Покупатели', done ? Math.round(income(p.type, p.level) / 25) + ' / день' : '—'],
    ['Улучшение', max ? '—' : done ? 'доступно сейчас' : 'после постройки'],
  ];
  openSheet(`<h3>${t.name}</h3>${rows.map(([a, b]) => `<div class="row"><span>${a}</span><b>${b}</b></div>`).join('')}
    <button class="act" id="upBtn" ${!done || max || S.coins < cost ? 'disabled' : ''}>${max ? 'Максимальный уровень' : `Улучшить за ${fmt(cost)} ₵`}</button>`);
  sheetKind = 'info';
  $('upBtn').onclick = async () => { if (apply(await api('upgrade', { plot: selected }))) toast('Улучшено!'); };
}

// --- меню: кристаллы за Stars + обмен ---
function openMenu() { if (!ready()) return; cancelMode(); closeSheet(); if (!S.claimed) return openStarter(); sheetKind = 'menu'; renderMenu(); }
function renderMenu() {
  openSheet(`<h3>Кристаллы ◆</h3>${cfg.packs.map((p) => `<div class="pack"><b>${p.crystals} ◆</b>
      <button data-s="${p.id}">${fmt(p.stars)} ⭐</button>
      <button data-m="${p.id}" class="money">💳 $${(p.cents / 100).toFixed(2)}</button></div>`).join('')}
  <h3 style="margin-top:14px">Обмен на монеты</h3><div class="list">${cfg.exchange.map((e) => `<button data-e="${e.id}">${e.crystals} ◆ <span>${fmt(e.coins)} ₵</span></button>`).join('')}</div>`);
  sheetKind = 'menu';
  $('sheet').querySelectorAll('[data-s]').forEach((b) => (b.onclick = () => buy(b.dataset.s)));
  $('sheet').querySelectorAll('[data-m]').forEach((b) => (b.onclick = () => buyMoney(b.dataset.m)));
  $('sheet').querySelectorAll('[data-e]').forEach((b) => (b.onclick = async () => { if (apply(await api('exchange', { pack: b.dataset.e }))) toast('Обмен выполнен'); }));
}
async function buy(pack) {
  const r = await api('invoice', { pack });
  if (r.error) return toast(r.error);
  if (r.dev) { apply(r); return toast('Тест: кристаллы выданы'); }
  if (!tg) return toast('Откройте игру в Telegram');
  tg.openInvoice(r.link, (st) => { if (st === 'paid') { toast('Оплачено!'); setTimeout(refresh, 1500); } });
}

// оплата деньгами: страница оплаты открывается во внешнем браузере
async function buyMoney(pack) {
  const r = await api('checkout', { pack });
  if (r.error) return toast(r.error);
  if (r.dev) { apply(r); return toast('Тест: кристаллы выданы'); }
  toast('Открываю страницу оплаты…');
  if (tg?.openLink) tg.openLink(r.url, { try_instant_view: false });
  else window.open(r.url, '_blank');
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && S) refresh(); });

$('bBuild').onclick = openCats;
$('bMenu').onclick = openMenu;
$('gems').onclick = openMenu;

/* ================= СТАРТ ================= */
await refresh();
setInterval(refresh, 4000);
setInterval(() => { if (sheetKind === 'info') renderInfo(); }, 1000);
