/* السوق الشامل — منطق الواجهة (طبقة البيانات: Firestore مباشرة، بلا خادم وسيط)
   التطبيق يعرف معرّف مشروع Firebase فقط — كل منطق الجلب يعمل في محرك منفصل. */
const state = {
  q: '', sources: new Set(), category: 'all', city: 'all',
  currency: 'all', min: '', max: '', sort: 'collected', page: 1,
};
let favMode = false;
let viewMode = localStorage.getItem('souq-view') || 'grid';

const CUR_LABEL = { USD: '$', SYP: 'ل.س', TRY: 'ل.ت' };
let facets = null;
let allItems = [];        // لقطة الإعلانات النشطة (كاش محلي 10 دقائق)
let snapshotLoaded = false;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtNum = (n) => Number(n).toLocaleString('en-US');

/* صور عبر بروكسي عام: لا يكشف IP المستخدم للمصادر ويتجاوز منع الربط المباشر */
const imgProxy = (src) => src
  ? `https://images.weserv.nl/?url=${encodeURIComponent(String(src).replace(/^https?:\/\//, ''))}&w=520&output=webp`
  : '';

/* تطبيع عربي خفيف للبحث: تشكيل، همزات، ة/ه، ى/ي */
function normAr(s) {
  return String(s || '')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase();
}

const ICONS = {
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6.5-5.4-6.5-10.3A6.5 6.5 0 0 1 12 4a6.5 6.5 0 0 1 6.5 6.7C18.5 15.6 12 21 12 21z"/><circle cx="12" cy="10.6" r="2.3"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.5s-7.5-4.6-9.5-9A5.4 5.4 0 0 1 12 6.6a5.4 5.4 0 0 1 9.5 4.9c-2 4.4-9.5 9-9.5 9z"/></svg>',
  prev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>',
  next: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  ext: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 5h5v5M19 5l-8 8"/><path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>',
};

/* ---------- طبقة البيانات: Firestore REST (قراءة عامة فقط) ---------- */
const FS_PROJECT = String(window.FIREBASE_PROJECT_ID || '').trim();
const FS_BASE = `https://firestore.googleapis.com/v1/projects/${FS_PROJECT}/databases/(default)/documents`;
const SNAPSHOT_KEY = 'souq-snapshot-v1';
const SNAPSHOT_TTL = 10 * 60 * 1000;   // 10 دقائق — توفير حصة القراءة
const SNAPSHOT_LIMIT = 500;            // أحدث 500 إعلان نشط

function fsVal(v) {
  if (v == null || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fsVal);
  if ('mapValue' in v) {
    const o = {};
    for (const [k, x] of Object.entries(v.mapValue.fields || {})) o[k] = fsVal(x);
    return o;
  }
  return null;
}

function fsDecode(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = fsVal(v);
  return out;
}

function safeParse(s) {
  try { return typeof s === 'string' ? JSON.parse(s) : s; } catch { return null; }
}

async function fsGetDoc(path) {
  const res = await fetch(`${FS_BASE}/${path}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore ${res.status}`);
  const doc = await res.json();
  return fsDecode(doc.fields);
}

async function fsQueryListings() {
  const res = await fetch(`${FS_BASE}:runQuery`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'listings' }],
        where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'active' } } },
        orderBy: [{ field: { fieldPath: 'created_at' }, direction: 'DESCENDING' }],
        limit: SNAPSHOT_LIMIT,
      },
    }),
  });
  if (!res.ok) throw new Error(`فشل الاستعلام: ${res.status} — تحقق من الفهرس المركّب وقواعد القراءة`);
  const rows = await res.json();
  const items = [];
  for (const row of rows || []) {
    if (!row.document) continue; // نتيجة فارغة
    const f = fsDecode(row.document.fields);
    items.push({
      id: String(row.document.name || '').split('/').pop(),
      source: f.source || '',
      source_name: f.source_name || f.source || '',
      url: f.url || '',
      title: f.title || '',
      description: f.description ?? null,
      price: f.price ?? null,
      currency: f.currency ?? null,
      price_alt: f.price_alt ?? null,
      currency_alt: f.currency_alt ?? null,
      negotiable: !!f.negotiable,
      urgent: !!f.urgent,
      featured: !!f.featured,
      category: f.category ?? null,
      category_original: f.category_original ?? null,
      city: f.city ?? null,
      area: f.area ?? null,
      image: f.image ?? null,
      images: Array.isArray(f.images) ? f.images : [],
      posted_at: f.posted_at ?? null,
      posted_relative: f.posted_relative ?? null,
      extra: safeParse(f.extra),
      collected_at: f.collected_at ?? null,
      created_at: f.created_at ?? null,
    });
  }
  return items;
}

async function loadSnapshot() {
  try {
    const cached = JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || 'null');
    if (cached && Date.now() - cached.ts < SNAPSHOT_TTL && Array.isArray(cached.items)) {
      allItems = cached.items;
      snapshotLoaded = true;
      return;
    }
  } catch { /* كاش تالف — نعيد الجلب */ }
  allItems = await fsQueryListings();
  snapshotLoaded = true;
  try { localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ ts: Date.now(), items: allItems })); } catch { /* امتلأ التخزين */ }
}

/* ---------- المفضلة (localStorage) ---------- */
const FAV_KEY = 'souq-favs';
const FAV_CAP = 80;
function loadFavs() {
  try {
    const raw = JSON.parse(localStorage.getItem(FAV_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}
function saveFavs(f) {
  try { localStorage.setItem(FAV_KEY, JSON.stringify(f)); } catch { /* امتلأ التخزين */ }
}
function isFaved(id) { return !!loadFavs()[id]; }
function updateFavCount() {
  const n = Object.keys(loadFavs()).length;
  $('favCount').textContent = n;
  $('favCount').classList.toggle('hidden', n === 0);
  $('favToggle').classList.toggle('active', favMode || n > 0);
}
function toggleFav(item, btnEl) {
  const favs = loadFavs();
  const id = item.id;
  if (favs[id]) {
    delete favs[id];
    toast('أُزيل من المفضلة');
  } else {
    favs[id] = {
      id, source: item.source, source_name: item.source_name, url: item.url,
      title: item.title, description: (item.description || '').slice(0, 1200),
      price: item.price, currency: item.currency, price_alt: item.price_alt, currency_alt: item.currency_alt,
      negotiable: item.negotiable, urgent: item.urgent, featured: item.featured,
      category: item.category, category_original: item.category_original,
      city: item.city, area: item.area, image: item.image,
      images: (item.images || []).slice(0, 4), posted_at: item.posted_at,
      posted_relative: item.posted_relative, collected_at: item.collected_at,
    };
    // تحديد السعة: إبقاء الأحدث إضافة
    const keys = Object.keys(favs);
    if (keys.length > FAV_CAP) keys.slice(0, keys.length - FAV_CAP).forEach((k) => delete favs[k]);
    toast('أُضيف إلى المفضلة');
  }
  saveFavs(favs);
  updateFavCount();
  if (btnEl) {
    const on = isFaved(id);
    btnEl.classList.toggle('faved', on);
    btnEl.classList.remove('pop');
    void btnEl.offsetWidth; // إعادة تشغيل الحركة
    btnEl.classList.add('pop');
  }
  if (favMode) renderFavs();
}

/* ---------- تنبيهات ---------- */
function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => el.classList.add('hide'), 1800);
  setTimeout(() => el.remove(), 2200);
}

/* ---------- الثيم ---------- */
function bindTheme() {
  $('themeToggle').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('souq-theme', next); } catch { /* */ }
    const b = $('themeToggle');
    b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop');
  });
}

/* ---------- عدّاد متحرك للإحصاءات ---------- */
function animateCount(el, target, dur = 900) {
  const from = 0;
  const start = performance.now();
  function frame(now) {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3); // easeOutCubic
    el.textContent = fmtNum(Math.round(from + (target - from) * eased));
    if (t < 1) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function renderStats(stats, catCount = 0) {
  const srcCount = new Set((stats.per_source || []).map((s) => s.source)).size;
  $('stats').innerHTML = `
    <div class="stat-item"><b data-target="${stats.total || 0}">0</b><span>إعلان مجمّع</span></div>
    <div class="stat-item"><b data-target="${srcCount}">0</b><span>مصادر سورية</span></div>
    <div class="stat-item"><b data-target="${catCount}">0</b><span>فئة مصنّفة</span></div>`;
  document.querySelectorAll('.stat-item b').forEach((b) => animateCount(b, +b.dataset.target));
}

/* ---------- النصوص المساعدة ---------- */
function priceHtml(item) {
  const parts = [];
  if (item.price != null) {
    const cur = CUR_LABEL[item.currency] || item.currency || '';
    parts.push(`<span class="price-main">${fmtNum(item.price)} ${esc(cur)}</span>`);
  }
  if (item.price_alt != null) {
    const cur2 = CUR_LABEL[item.currency_alt] || item.currency_alt || '';
    parts.push(`<span class="price-alt">≈ ${fmtNum(item.price_alt)} ${esc(cur2)}</span>`);
  }
  if (!parts.length) parts.push('<span class="price-alt">السعر غير مذكور</span>');
  return parts.join('');
}

function dateHtml(item) {
  if (item.posted_relative) return `منذ ${esc(item.posted_relative)}`;
  if (item.posted_at) return esc(String(item.posted_at).replaceAll('-', '/'));
  const d = new Date(item.collected_at || item.created_at || Date.now());
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

function placeHtml(item) {
  const bits = [item.city, item.area].filter(Boolean);
  return bits.length ? esc(bits.join(' — ')) : 'غير محدد';
}

/* ---------- الهيكل العظمي ---------- */
function renderSkeleton(n = 12) {
  $('grid').innerHTML = Array.from({ length: n }, () => `
    <div class="skel">
      <div class="bar skel-media"></div>
      <div class="bar skel-line" style="width:85%"></div>
      <div class="bar skel-line" style="width:50%"></div>
    </div>`).join('');
  $('empty').classList.add('hidden');
}

/* ---------- البطاقات ---------- */
function cardHtml(it, i) {
  const faved = isFaved(it.id);
  const img = it.image
    ? `<img loading="lazy" src="${esc(imgProxy(it.image))}" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"/>
       <div class="media-fallback" style="display:none">${esc((it.title || '؟').trim().charAt(0))}</div>`
    : `<div class="media-fallback">${esc((it.title || '؟').trim().charAt(0))}</div>`;
  return `
  <article class="card-item" data-id="${esc(it.id)}" style="animation-delay:${Math.min(i * 30, 450)}ms" title="${esc(it.title)}">
    <div class="card-media">
      ${img}
      <div class="badges">
        <span class="badge" style="background:${esc(it._srcColor)}">${esc(it.source_name)}</span>
        ${it.featured ? '<span class="badge featured">مميز</span>' : ''}
        ${it.urgent ? '<span class="badge urgent">مستعجل</span>' : ''}
      </div>
      <button class="fav-btn ${faved ? 'faved' : ''}" data-fav="${esc(it.id)}" type="button" title="إضافة/إزالة من المفضلة" aria-label="المفضلة">${ICONS.heart}</button>
    </div>
    <div class="card-body">
      <h3 class="card-title">${esc(it.title)}</h3>
      <div class="price-row">${priceHtml(it)}</div>
      ${it.negotiable ? '<span class="tag">قابل للتفاوض</span>' : ''}
      <div class="card-meta">
        <span class="place">${ICONS.pin} ${placeHtml(it)}</span>
        <span>${dateHtml(it)}</span>
      </div>
    </div>
  </article>`;
}

function bindCards(items) {
  document.querySelectorAll('.card-item').forEach((el) => {
    el.addEventListener('click', () => {
      const item = items.find((x) => x.id === el.dataset.id);
      if (item) openModal(item);
    });
  });
  document.querySelectorAll('.fav-btn').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = items.find((x) => x.id === b.dataset.fav);
      if (item) toggleFav(item, b);
    });
  });
}

function renderGrid(items) {
  if (!items.length) {
    $('grid').innerHTML = '';
    $('empty').classList.remove('hidden');
    return;
  }
  $('empty').classList.add('hidden');
  $('grid').innerHTML = items.map(cardHtml).join('');
  bindCards(items);
}

function renderFavs() {
  const favs = Object.values(loadFavs())
    .sort((a, b) => String(b.collected_at || '').localeCompare(String(a.collected_at || '')));
  if (!favs.length) {
    $('grid').innerHTML = '';
    $('empty').classList.remove('hidden');
    $('resultsInfo').textContent = 'المفضلة فارغة — اضغط القلب على أي إعلان لحفظه هنا (محفوظ على هذا الجهاز)';
    $('pagination').innerHTML = '';
    return;
  }
  const colors = Object.fromEntries((facets?.sources || []).map((s) => [s.source, s.color]));
  favs.forEach((f) => { f._srcColor = colors[f.source] || '#334155'; });
  $('empty').classList.add('hidden');
  $('grid').innerHTML = favs.map(cardHtml).join('');
  bindCards(favs);
  $('resultsInfo').textContent = `${fmtNum(favs.length)} إعلان في المفضلة — محفوظة على هذا الجهاز`;
  $('pagination').innerHTML = '';
}

/* ---------- وضع المفضلة ---------- */
function setFavMode(on) {
  favMode = on;
  $('favToggle').classList.toggle('active', on);
  $('catNav').classList.toggle('hidden', on);
  if (on) {
    renderFavs();
  } else {
    load();
  }
}

/* ---------- ترقيم الصفحات ---------- */
function renderPagination(page, pages) {
  const el = $('pagination');
  if (pages <= 1) { el.innerHTML = ''; return; }
  const btns = [];
  const win = 2;
  const push = (p, label, disabled, active) => `
    <button class="page-btn ${active ? 'active' : ''}" ${disabled ? 'disabled' : ''} data-p="${p}">${label}</button>`;
  btns.push(push(page - 1, '‹ السابق', page <= 1, false));
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= win) btns.push(push(p, p, false, p === page));
    else if (Math.abs(p - page) === win + 1) btns.push(push(p, '…', true, false));
  }
  btns.push(push(page + 1, 'التالي ›', page >= pages, false));
  el.innerHTML = btns.join('');
  el.querySelectorAll('.page-btn[data-p]').forEach((b) => {
    b.addEventListener('click', () => { state.page = +b.dataset.p; load(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
  });
}

/* ---------- نافذة التفاصيل مع معرض صور ---------- */
let modalItem = null;
let mIdx = 0;
let mImgs = [];

function gallerySet(i) {
  if (!mImgs.length) return;
  mIdx = (i + mImgs.length) % mImgs.length;
  const main = $('mMain');
  main.src = imgProxy(mImgs[mIdx]);
  main.style.animation = 'none'; void main.offsetWidth; main.style.animation = '';
  $('modalBody').querySelectorAll('.m-thumbs img').forEach((x) => x.classList.toggle('active', +x.dataset.i === mIdx));
}

function openModal(item) {
  modalItem = item;
  mImgs = item.images && item.images.length ? item.images : (item.image ? [item.image] : []);
  mIdx = 0;
  const attrs = item.extra && typeof item.extra === 'object' && item.extra.attributes ? item.extra.attributes : null;
  $('modalBody').innerHTML = `
    <button class="modal-close" id="mClose" aria-label="إغلاق">${ICONS.close}</button>
    <div class="m-gallery">
      ${mImgs.length ? `
      <div class="m-main-wrap">
        <img class="m-main-img" id="mMain" src="${esc(imgProxy(mImgs[0]))}" alt=""/>
        ${mImgs.length > 1 ? `
          <button class="m-arrow prev" id="mPrev" aria-label="الصورة السابقة">${ICONS.prev}</button>
          <button class="m-arrow next" id="mNext" aria-label="الصورة التالية">${ICONS.next}</button>` : ''}
      </div>` : ''}
      ${mImgs.length > 1 ? `<div class="m-thumbs">${mImgs.map((s, i) => `<img src="${esc(imgProxy(s))}" data-i="${i}" class="${i === 0 ? 'active' : ''}" alt=""/>`).join('')}</div>` : ''}
    </div>
    <div class="m-content">
      <h2 class="m-title">${esc(item.title)}</h2>
      <div class="m-price-row">${priceHtml(item)}</div>
      <div class="m-meta-grid">
        <div class="m-meta-item" style="animation-delay:0ms"><span>المصدر</span>${esc(item.source_name)}</div>
        <div class="m-meta-item" style="animation-delay:40ms"><span>الفئة</span>${esc(item.category || item.category_original || 'غير مصنف')}</div>
        <div class="m-meta-item" style="animation-delay:80ms"><span>الموقع</span>${placeHtml(item)}</div>
        <div class="m-meta-item" style="animation-delay:120ms"><span>النشر</span>${dateHtml(item)}</div>
        ${item.negotiable ? '<div class="m-meta-item" style="animation-delay:160ms"><span>السعر</span>قابل للتفاوض</div>' : ''}
        ${item.urgent ? '<div class="m-meta-item" style="animation-delay:200ms"><span>الحالة</span>بيع مستعجل</div>' : ''}
      </div>
      ${item.description ? `<div class="m-section-title">الوصف</div><p class="m-desc">${esc(item.description)}</p>` : ''}
      ${attrs ? `<div class="m-section-title">المواصفات</div><div class="m-attrs">${esc(attrs)}</div>` : ''}
      <div class="m-actions">
        <a class="btn primary" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${ICONS.ext} فتح الإعلان الأصلي</a>
        <button class="btn outline" id="mCopy" type="button">${ICONS.copy} نسخ الرابط</button>
      </div>
    </div>`;
  const modal = $('modal');
  modal.classList.remove('hidden', 'closing');
  document.body.style.overflow = 'hidden';
  $('mClose').onclick = closeModal;
  if (mImgs.length > 1) {
    $('mPrev').onclick = () => gallerySet(mIdx - 1);
    $('mNext').onclick = () => gallerySet(mIdx + 1);
    $('modalBody').querySelectorAll('.m-thumbs img').forEach((t) => {
      t.addEventListener('click', () => gallerySet(+t.dataset.i));
    });
  }
  const copyBtn = $('mCopy');
  if (copyBtn) copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(item.url);
      toast('تم نسخ رابط الإعلان');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = item.url;
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('تم نسخ رابط الإعلان'); } catch { toast('تعذر النسخ — انسخه من الإعلان الأصلي'); }
      ta.remove();
    }
  };
}
function closeModal() {
  const modal = $('modal');
  modal.classList.add('closing');
  setTimeout(() => {
    modal.classList.add('hidden');
    modal.classList.remove('closing');
    document.body.style.overflow = '';
  }, 200);
}
$('modalBackdrop').addEventListener('click', closeModal);
document.addEventListener('keydown', (e) => {
  const modalOpen = !$('modal').classList.contains('hidden');
  if (e.key === 'Escape' && modalOpen) closeModal();
  if (modalOpen && mImgs.length > 1) {
    if (e.key === 'ArrowLeft') gallerySet(mIdx + 1);   // RTL: اليسار = التالي
    if (e.key === 'ArrowRight') gallerySet(mIdx - 1);
  }
  if (e.key === '/' && !modalOpen) {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
    e.preventDefault();
    $('q').focus();
    $('q').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
});

/* ---------- الفلاتر والفئات ---------- */
const CAT_ICONS = {
  'عقارات': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10.5 9-6.5 9 6.5"/><path d="M5 9.5V20h14V9.5"/><path d="M10 20v-5h4v5"/></svg>',
  'سيارات ومركبات': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16v-3l1.7-4.3A2 2 0 0 1 7.6 7.4h8.8a2 2 0 0 1 1.9 1.3L20 13v3"/><path d="M4 16h16"/><circle cx="7.5" cy="16.5" r="1.8"/><circle cx="16.5" cy="16.5" r="1.8"/></svg>',
  'إلكترونيات وموبايلات': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M10.5 18h3"/></svg>',
  'أثاث ومفروشات': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12V8a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v4"/><path d="M4 12a2 2 0 0 1 2 2v2h12v-2a2 2 0 0 1 4 0v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2z" transform="translate(1 0) scale(0.92)"/></svg>',
  'وظائف': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="12" rx="2"/><path d="M9 8V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/><path d="M3 13h18"/></svg>',
};
const DEFAULT_CAT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 13.4 12 22l-8.6-8.6A2 2 0 0 1 3 12V5a2 2 0 0 1 2-2h7a2 2 0 0 1 1.4.6l7.2 7.2a2 2 0 0 1 0 2.6z" transform="rotate(180 12 12)"/><circle cx="8.5" cy="8.5" r="1.4"/></svg>';

function renderFacets() {
  if (!facets) return;
  // شرائح المصادر
  const chipWrap = $('sourceChips');
  chipWrap.innerHTML = (facets.sources || []).map((s) => `
    <button class="chip ${state.sources.has(s.source) ? 'active' : ''}" data-src="${esc(s.source)}">
      <span class="dot" style="background:${esc(s.color)}"></span>${esc(s.name)}
      <span class="count">(${fmtNum(s.count)})</span>
    </button>`).join('');
  chipWrap.querySelectorAll('.chip').forEach((c) => {
    c.addEventListener('click', () => {
      const s = c.dataset.src;
      if (state.sources.has(s)) state.sources.delete(s); else state.sources.add(s);
      state.page = 1;
      renderFacets(); load();
    });
  });
  // الفئات (قائمة منسدلة)
  const catSel = $('category');
  const catVal = state.category;
  catSel.innerHTML = '<option value="all">كل الفئات</option>' +
    (facets.categories || []).filter((c) => c.category !== 'غير مصنف')
      .map((c) => `<option value="${esc(c.category)}">${esc(c.category)} (${fmtNum(c.c)})</option>`).join('');
  catSel.value = [...catSel.options].some((o) => o.value === catVal) ? catVal : 'all';
  // المدن
  const citySel = $('city');
  const cityVal = state.city;
  citySel.innerHTML = '<option value="all">كل المدن</option>' +
    (facets.cities || []).map((c) => `<option value="${esc(c.city)}">${esc(c.city)} (${fmtNum(c.c)})</option>`).join('');
  citySel.value = [...citySel.options].some((o) => o.value === cityVal) ? cityVal : 'all';
  // التنقل السريع: أعلى الفئات
  const topCats = (facets.categories || []).filter((c) => c.category !== 'غير مصنف').slice(0, 9);
  $('catNav').innerHTML = topCats.map((c) => `
    <button class="cat-chip ${state.category === c.category ? 'active' : ''}" data-cat="${esc(c.category)}">
      ${CAT_ICONS[c.category] || DEFAULT_CAT_ICON}${esc(c.category)}
      <span class="count">(${fmtNum(c.c)})</span>
    </button>`).join('');
  $('catNav').querySelectorAll('.cat-chip').forEach((ch) => {
    ch.addEventListener('click', () => {
      state.category = state.category === ch.dataset.cat ? 'all' : ch.dataset.cat;
      $('category').value = state.category;
      state.page = 1;
      renderFacets(); load();
    });
  });
  // مصادر التذييل
  $('footerSources').innerHTML = (facets.sources || []).map((s) =>
    `<li><span class="dot" style="background:${esc(s.color)}"></span>${esc(s.name)} — ${fmtNum(s.count)} إعلان</li>`).join('');
}

/* ---------- الفلترة والعرض (على الجهاز — من لقطة واحدة) ---------- */
function applyFilters(items) {
  const q = normAr(state.q);
  const min = state.min !== '' && isFinite(+state.min) ? +state.min : null;
  const max = state.max !== '' && isFinite(+state.max) ? +state.max : null;
  const cur = state.currency !== 'all' ? state.currency : null;
  const priceFiltered = cur && (min != null || max != null);

  let out = items.filter((it) => {
    if (q && !(normAr(it.title).includes(q) || normAr(it.description).includes(q))) return false;
    if (state.sources.size && !state.sources.has(it.source)) return false;
    if (state.category !== 'all' && it.category !== state.category) return false;
    if (state.city !== 'all' && it.city !== state.city) return false;
    if (priceFiltered) {
      // السعر الأساسي أو البديل بالعملة المطلوبة
      const vals = [];
      if (it.currency === cur && it.price != null) vals.push(it.price);
      if (it.currency_alt === cur && it.price_alt != null) vals.push(it.price_alt);
      if (!vals.length) return false;
      if (min != null && !vals.some((v) => v >= min)) return false;
      if (max != null && !vals.some((v) => v <= max)) return false;
    }
    return true;
  });

  const byCollected = (a, b) => String(b.collected_at || b.created_at || '').localeCompare(String(a.collected_at || a.created_at || ''));
  if (state.sort === 'collected') {
    out.sort(byCollected);
  } else if (state.sort === 'newest_posted') {
    out.sort((a, b) => String(b.posted_at || b.collected_at || '').localeCompare(String(a.posted_at || a.collected_at || '')));
  } else if (state.sort === 'price_asc' || state.sort === 'price_desc') {
    const dir = state.sort === 'price_asc' ? 1 : -1;
    const priceOf = (it) => {
      if (it.currency === cur && it.price != null) return it.price;
      if (it.currency_alt === cur && it.price_alt != null) return it.price_alt;
      return Number.POSITIVE_INFINITY; // بلا سعر بالعملة المطلوبة — آخراً
    };
    out.sort((a, b) => (priceOf(a) - priceOf(b)) * dir || byCollected(a, b));
  }
  return out;
}

function load() {
  if (!snapshotLoaded) { renderSkeleton(); return; }
  const per = 24;
  const filtered = applyFilters(allItems);
  const pages = Math.max(1, Math.ceil(filtered.length / per));
  if (state.page > pages) state.page = pages;
  if (state.page < 1) state.page = 1;
  const items = filtered.slice((state.page - 1) * per, state.page * per);

  // مزامنة الحالة مع رابط الصفحة
  const p = new URLSearchParams();
  if (state.q) p.set('q', state.q);
  if (state.sources.size) p.set('source', [...state.sources].join(','));
  if (state.category !== 'all') p.set('category', state.category);
  if (state.city !== 'all') p.set('city', state.city);
  if (state.currency !== 'all') p.set('currency', state.currency);
  if (state.min !== '') p.set('min', state.min);
  if (state.max !== '') p.set('max', state.max);
  if (state.sort !== 'collected') p.set('sort', state.sort);
  if (state.page > 1) p.set('page', state.page);
  history.replaceState(null, '', p.toString() ? `?${p.toString()}` : location.pathname);

  const colors = Object.fromEntries((facets?.sources || []).map((s) => [s.source, s.color]));
  items.forEach((it) => { it._srcColor = colors[it.source] || '#334155'; });
  renderGrid(items);
  renderPagination(state.page, pages);
  $('resultsInfo').textContent = `${fmtNum(filtered.length)} إعلان مطابق — صفحة ${state.page} من ${pages}`;
}

/* ---------- الحالة من الرابط ---------- */
function initStateFromUrl() {
  const p = new URLSearchParams(location.search);
  if (p.get('q')) state.q = p.get('q');
  if (p.get('source')) state.sources = new Set(p.get('source').split(','));
  if (p.get('category')) state.category = p.get('category');
  if (p.get('city')) state.city = p.get('city');
  if (p.get('currency')) state.currency = p.get('currency');
  if (p.get('min')) state.min = p.get('min');
  if (p.get('max')) state.max = p.get('max');
  if (p.get('sort')) state.sort = p.get('sort');
  if (p.get('page')) state.page = +p.get('page') || 1;
  $('q').value = state.q;
  $('qMini').value = state.q;
  $('sort').value = state.sort;
  $('currency').value = state.currency;
  $('min').value = state.min;
  $('max').value = state.max;
}

/* ---------- السلوكات المتحركة: شريط التقدم، المصغّر، العودة للأعلى ---------- */
function bindScrollEffects() {
  const fill = $('progressFill');
  const topbar = $('topbar');
  const minibar = $('minibar');
  const btt = $('backToTop');
  let ticking = false;

  function onScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      const st = window.scrollY;
      const h = document.documentElement.scrollHeight - window.innerHeight;
      fill.style.width = h > 0 ? `${Math.min(100, (st / h) * 100)}%` : '0%';
      topbar.classList.toggle('scrolled', st > 8);
      const toolbar = $('toolbar');
      const past = toolbar.getBoundingClientRect().bottom < 58; // أسفل الشريط العلوي
      minibar.classList.toggle('open', past && !favMode);
      btt.classList.toggle('hidden', st < 600);
      ticking = false;
    });
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  btt.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  $('miniFilters').addEventListener('click', () => {
    $('toolbar').scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => $('q').focus({ preventScroll: true }), 450);
  });
}

/* ---------- تبديل نمط العرض ---------- */
function bindViewToggle() {
  const wrap = $('viewToggle');
  const apply = () => {
    $('grid').classList.toggle('list-view', viewMode === 'list');
    wrap.classList.toggle('is-list', viewMode === 'list');
    $('viewGrid').classList.toggle('active', viewMode === 'grid');
    $('viewList').classList.toggle('active', viewMode === 'list');
  };
  $('viewGrid').addEventListener('click', () => { viewMode = 'grid'; localStorage.setItem('souq-view', viewMode); apply(); });
  $('viewList').addEventListener('click', () => { viewMode = 'list'; localStorage.setItem('souq-view', viewMode); apply(); });
  apply();
}

/* ---------- ربط عناصر التحكم ---------- */
function bindControls() {
  let t;
  const onQ = (val, mirror) => {
    clearTimeout(t);
    t = setTimeout(() => {
      state.q = val.trim(); state.page = 1;
      if (favMode && state.q) setFavMode(false); // البحث يعود للوضع العادي
      else if (favMode) renderFavs();
      else load();
      mirror();
    }, 350);
  };
  $('q').addEventListener('input', (e) => { $('qMini').value = e.target.value; $('qClear').classList.toggle('hidden', !e.target.value); onQ(e.target.value, () => {}); });
  $('qMini').addEventListener('input', (e) => { $('q').value = e.target.value; $('qClear').classList.toggle('hidden', !e.target.value); onQ(e.target.value, () => {}); });
  $('qClear').addEventListener('click', () => {
    state.q = ''; state.page = 1;
    $('q').value = ''; $('qMini').value = '';
    $('qClear').classList.add('hidden');
    if (favMode) setFavMode(false); else load();
    $('q').focus();
  });
  $('sort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    if ((state.sort === 'price_asc' || state.sort === 'price_desc') && state.currency === 'all') {
      state.currency = 'USD'; $('currency').value = 'USD';
    }
    state.page = 1; if (favMode) setFavMode(false); else load();
  });
  $('currency').addEventListener('change', (e) => { state.currency = e.target.value; state.page = 1; if (favMode) setFavMode(false); else load(); });
  $('category').addEventListener('change', (e) => { state.category = e.target.value; state.page = 1; renderFacets(); if (favMode) setFavMode(false); else load(); });
  $('city').addEventListener('change', (e) => { state.city = e.target.value; state.page = 1; if (favMode) setFavMode(false); else load(); });
  $('min').addEventListener('input', (e) => { state.min = e.target.value; state.page = 1; clearTimeout(t); t = setTimeout(() => { if (favMode) setFavMode(false); else load(); }, 500); });
  $('max').addEventListener('input', (e) => { state.max = e.target.value; state.page = 1; clearTimeout(t); t = setTimeout(() => { if (favMode) setFavMode(false); else load(); }, 500); });
  $('reset').addEventListener('click', () => {
    Object.assign(state, { q: '', sources: new Set(), category: 'all', city: 'all', currency: 'all', min: '', max: '', sort: 'collected', page: 1 });
    $('q').value = ''; $('qMini').value = ''; $('qClear').classList.add('hidden');
    $('sort').value = 'collected'; $('currency').value = 'all';
    $('min').value = ''; $('max').value = '';
    renderFacets();
    if (favMode) setFavMode(false); else load();
  });
  $('favToggle').addEventListener('click', () => {
    setFavMode(!favMode);
    const b = $('favToggle');
    b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop');
    if (favMode) window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  $('brandHome').addEventListener('click', (e) => {
    if (favMode || state.q || state.page > 1) {
      e.preventDefault();
      if (favMode) setFavMode(false);
      $('reset').click();
    }
  });
}

/* ---------- الإقلاع ---------- */
async function init() {
  initStateFromUrl();
  bindControls();
  bindTheme();
  bindViewToggle();
  bindScrollEffects();
  updateFavCount();
  if ($('q').value) $('qClear').classList.remove('hidden');
  renderSkeleton();

  if (!FS_PROJECT || FS_PROJECT.startsWith('REPLACE')) {
    $('grid').innerHTML = '';
    $('resultsInfo').textContent = 'لم يُضبط معرّف مشروع Firebase بعد — عدّل ملف firebase-config.js (سطر واحد)';
    return;
  }

  // الإحصاءات والفلاتر من مستندَي meta (قراءتان فقط)
  try {
    const [statsDoc, facetsDoc] = await Promise.all([fsGetDoc('meta/stats'), fsGetDoc('meta/facets')]);
    if (statsDoc) renderStats(statsDoc, (facetsDoc?.categories || []).length);
    if (facetsDoc) { facets = facetsDoc; renderFacets(); }
  } catch { /* الإحصاءات اختيارية */ }

  // لقطة الإعلانات (كاش 10 دقائق)
  try {
    await loadSnapshot();
  } catch (e) {
    $('grid').innerHTML = '';
    $('resultsInfo').textContent = 'تعذر تحميل البيانات — تأكد من قواعد أمان Firestore ومن الفهرس المركّب (status + created_at)';
    return;
  }
  load();
}
init();
