/* ======================================================================
   OCHI — AI-примерка очков по фото.

   Фронтенд полностью статический: никаких API-ключей и сборщика.
   Фото уходит только по нажатию «Примерить» на ENDPOINT, который можно
   задать через window.OCHI_CONFIG.tryOnEndpoint (по умолчанию /api/try-on).
   ====================================================================== */

const TRYON_SYSTEM_PROMPT = `Edit the user's portrait photo to realistically place the eyeglasses from the reference eyewear image onto the person's face.

Strict identity preservation:
- Keep the person's face, eyes, eyebrows, nose shape, skin texture, hair, expression, head pose, and camera angle completely unchanged.
- Do not beautify, retouch, age, or alter facial proportions.

Eyewear fit & perspective:
- Match the exact frame silhouette, bridge, rim thickness, color, and lens tint from the reference eyewear image.
- Align the glasses accurately to the bridge of the nose, temples, and eye line for the current head angle (front, 3/4, or profile).
- If the head is turned, apply natural perspective foreshortening and hide/occlude the far temple naturally behind hair or cheek.

Lighting & lenses:
- Keep lenses semi-transparent so the eyes and irises remain clearly visible through the glass.
- Add subtle realistic reflections on the lenses matching the room/outdoor light source.
- Cast soft, physically plausible contact shadows from the nose pads, frame, and temples onto the bridge of the nose and cheeks.
- Keep the original background and clothing untouched.`;

const ANGLE_INSTRUCTIONS = Object.freeze({
  auto: 'determine the head angle automatically (front, 3/4, or profile)',
  front: 'front view',
  three_quarter: 'three-quarter view',
  profile: 'profile view'
});

const FALLBACK_CATALOG = {
  'glasses-1': {
    title: 'Оправа №1',
    material: 'Металл',
    subtitle: 'Лёгкий металл · UV400',
    glb: 'glasses-1.glb',
    preview: 'previews/glasses-1.webp',
    stores: [
      { name: 'Оптика Центр', address: 'пр. Чуй, 120', price: 3200, lat: 42.8759, lng: 74.6036 },
      { name: 'Vistavka Eyewear', address: 'ул. Киевская, 95', price: 2750, lat: 42.8732, lng: 74.5941 }
    ]
  },
  'glasses-2': {
    title: 'Оправа №2',
    material: 'Ацетат',
    subtitle: 'Ацетат · поляризация',
    glb: 'glasses-2.glb',
    preview: 'previews/glasses-2.webp',
    stores: [
      { name: 'Оптика Центр', address: 'пр. Чуй, 120', price: 4100, lat: 42.8759, lng: 74.6036 },
      { name: 'Sun & Frame', address: 'ул. Токтогула, 140', price: 3500, lat: 42.8708, lng: 74.5912 }
    ]
  }
};

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const SMART_KM_COST = 250;
const DEFAULT_MAX_SIDE = 2048;
const DEFAULT_JPEG_QUALITY = 0.9;
const DEFAULT_TIMEOUT_MS = 120000;

const ASSET_BASE = new URL('./assets/', document.baseURI).href;
const CATALOG_URL = new URL('./data/stores.json', document.baseURI).href;

/* ---------- DOM ---------- */

const $ = (id) => document.getElementById(id);

const els = {
  photoInput: $('photoInput'),
  stagePanel: $('stagePanel'),
  stageEmpty: $('stageEmpty'),
  mediaFrame: $('mediaFrame'),
  sourceImage: $('sourceImage'),
  sourceBadge: $('sourceBadge'),
  compare: $('compare'),
  beforeImage: $('beforeImage'),
  afterImage: $('afterImage'),
  compareHandle: $('compareHandle'),
  stageLoading: $('stageLoading'),
  cancelBtn: $('cancelBtn'),
  stageError: $('stageError'),
  errorText: $('errorText'),
  retryBtn: $('retryBtn'),
  compareToolbar: $('compareToolbar'),
  downloadBtn: $('downloadBtn'),
  resultStale: $('resultStale'),
  compareViewButtons: Array.from(document.querySelectorAll('[data-compare-view]')),
  photoActions: Array.from(document.querySelectorAll('[data-action]')),
  photoHint: $('photoHint'),
  photoNotice: $('photoNotice'),
  frameQuick: $('frameQuick'),
  selectedFrameName: $('selectedFrameName'),
  selectedShopsBtn: $('selectedShopsBtn'),
  angleSelect: $('angleSelect'),
  styleNote: $('styleNote'),
  generateBtn: $('generateBtn'),
  generateNote: $('generateNote'),
  models: $('models'),
  shopsNavBtn: $('shopsNavBtn'),
  drawerBackdrop: $('drawerBackdrop'),
  drawer: $('drawer'),
  drawerTitle: $('drawerTitle'),
  drawerMeta: $('drawerMeta'),
  closeDrawer: $('closeDrawer'),
  geoBtn: $('geoBtn'),
  geoStatus: $('geoStatus'),
  sortSelect: $('sortSelect'),
  storeList: $('storeList'),
  selfieBackdrop: $('selfieBackdrop'),
  selfieModal: $('selfieModal'),
  closeSelfie: $('closeSelfie'),
  selfieView: $('selfieView'),
  selfieVideo: $('selfieVideo'),
  selfieStatus: $('selfieStatus'),
  selfieSpinner: $('selfieSpinner'),
  selfieStatusText: $('selfieStatusText'),
  selfieShot: $('selfieShot'),
  selfieCancel: $('selfieCancel'),
  selfieUploadFallback: $('selfieUploadFallback')
};

/* ---------- Состояние ---------- */

const state = {
  catalog: {},
  ids: [],
  activeId: null,
  refs: new Map(),
  loadingCatalog: true,
  photo: null,
  photoBusy: false,
  result: null,
  loading: false,
  error: null,
  requestSeq: 0,
  activeRequest: null,
  compareView: 'slider',
  compare: 50,
  compareDragging: false,
  comparePointerId: null,
  drawerOpen: false,
  drawerTrigger: null,
  userCoords: null,
  geoBusy: false,
  geoError: '',
  selfieOpen: false,
  selfieTrigger: null,
  selfieStream: null,
  selfieStarting: false,
  selfieReady: false,
  selfieError: '',
  selfieSession: 0
};

/* ---------- Утилиты ---------- */

class TryOnError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'TryOnError';
    this.code = code || 'tryon_error';
    this.status = status || 0;
  }
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function toFinite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function prefersReducedMotion() {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const priceFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });

function formatPrice(value) {
  return priceFormatter.format(value);
}

function plural(count, one, few, many) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function formatDistance(km) {
  if (!Number.isFinite(km)) return '';
  if (km < 1) return `${Math.max(0, Math.round(km * 1000))} м`;
  return `${km.toFixed(1).replace('.', ',')} км`;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const earthRadiusKm = 6371.0088;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadiusKm * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function createElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function getConfig() {
  const config = window.OCHI_CONFIG;
  return config && typeof config === 'object' ? config : {};
}

function getEndpoint() {
  return window.OCHI_CONFIG?.tryOnEndpoint || '/api/try-on';
}

function getMaxImageSide() {
  return Math.round(clamp(toFinite(getConfig().maxImageSide, DEFAULT_MAX_SIDE), 512, 4096));
}

function getJpegQuality() {
  return clamp(toFinite(getConfig().jpegQuality, DEFAULT_JPEG_QUALITY), 0.5, 0.95);
}

function getRequestTimeout() {
  return clamp(toFinite(getConfig().requestTimeoutMs, DEFAULT_TIMEOUT_MS), 15000, 300000);
}

function getAngleHint() {
  const value = els.angleSelect.value;
  return Object.prototype.hasOwnProperty.call(ANGLE_INSTRUCTIONS, value) ? value : 'auto';
}

function resolveAssetUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  try {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) {
      return new URL(raw, document.baseURI).href;
    }
    if (
      raw.startsWith('/') ||
      raw.startsWith('./') ||
      raw.startsWith('../') ||
      raw.startsWith('assets/')
    ) {
      return new URL(raw, document.baseURI).href;
    }
    return new URL(raw, ASSET_BASE).href;
  } catch {
    return '';
  }
}

/* ---------- Каталог ---------- */

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) return null;
  const price = Number(raw.price);
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  return {
    name,
    address: typeof raw.address === 'string' ? raw.address.trim() : '',
    price: Number.isFinite(price) ? price : null,
    lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
    lng: Number.isFinite(lng) && Math.abs(lng) <= 180 ? lng : null
  };
}

function normalizeCatalog(raw) {
  const result = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;

  for (const [id, item] of Object.entries(raw)) {
    if (!item || typeof item !== 'object') continue;
    const preview = typeof item.preview === 'string' ? item.preview.trim() : '';
    const glb = typeof item.glb === 'string' ? item.glb.trim() : '';
    if (!preview && !glb) continue;

    const subtitle = typeof item.subtitle === 'string' ? item.subtitle.trim() : '';
    result[id] = {
      id,
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : id,
      material: typeof item.material === 'string' && item.material.trim() ? item.material.trim() : subtitle,
      subtitle,
      glb,
      preview,
      stores: Array.isArray(item.stores) ? item.stores.map(normalizeStore).filter(Boolean) : []
    };
  }

  return result;
}

function getMinPrice(stores) {
  const prices = stores.map((store) => store.price).filter(Number.isFinite);
  return prices.length ? Math.min(...prices) : null;
}

function previewPlaceholder() {
  const wrap = createElement('span', 'preview-placeholder');
  wrap.innerHTML =
    '<svg viewBox="0 0 96 64" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="29" cy="38" r="17"/><circle cx="67" cy="38" r="17"/><path d="M46 35c1-4 3-7 6-9M12 27L5 20M84 27l7-7M40 35c3-2 11-2 16 0"/></g></svg>';
  return wrap;
}

function createPreviewImage(item, lazy) {
  const src = resolveAssetUrl(item.preview);
  if (!src) return previewPlaceholder();

  const img = document.createElement('img');
  img.alt = item.title;
  img.decoding = 'async';
  img.loading = lazy ? 'lazy' : 'eager';
  img.draggable = false;
  img.addEventListener(
    'error',
    () => {
      if (img.parentNode) img.replaceWith(previewPlaceholder());
    },
    { once: true }
  );
  img.src = src;
  return img;
}

function createModelCard(item) {
  const card = createElement('button', 'model-card');
  card.type = 'button';
  card.dataset.glassesId = item.id;
  card.setAttribute('aria-pressed', 'false');

  const preview = createElement('span', 'model-preview');
  preview.append(createPreviewImage(item, false));
  preview.append(createElement('span', 'model-material', item.material || 'Оправа'));

  const check = createElement('span', 'model-check');
  check.setAttribute('aria-hidden', 'true');
  check.innerHTML =
    '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.2l2.5 2.5 5.1-5.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  preview.append(check);

  const body = createElement('span', 'model-body');
  body.append(createElement('span', 'model-name', item.title));
  if (item.subtitle) body.append(createElement('span', 'model-sub', item.subtitle));

  const foot = createElement('span', 'model-foot');
  const minPrice = getMinPrice(item.stores);
  foot.append(
    createElement(
      'span',
      'model-price',
      minPrice !== null ? `от ${formatPrice(minPrice)} сом` : 'Цена по запросу'
    )
  );
  body.append(foot);

  card.append(preview, body);
  card.addEventListener('click', () => selectGlasses(item.id));
  return card;
}

function createFrameChip(item) {
  const chip = createElement('button', 'frame-chip');
  chip.type = 'button';
  chip.dataset.glassesId = item.id;
  chip.setAttribute('aria-pressed', 'false');

  const preview = createElement('span', 'frame-chip-preview');
  preview.append(createPreviewImage(item, false));
  chip.append(preview, createElement('span', 'frame-chip-name', item.title));
  chip.addEventListener('click', () => selectGlasses(item.id));
  return chip;
}

function renderCatalog() {
  state.refs.clear();
  els.models.replaceChildren();
  els.frameQuick.replaceChildren();

  if (!state.ids.length) {
    els.models.append(
      createElement('div', 'catalog-loading', 'Каталог оправ пока недоступен. Попробуйте обновить страницу.')
    );
    els.frameQuick.append(createElement('span', 'frame-quick-loading', 'Нет доступных оправ'));
    updateFrameSelectionUI();
    return;
  }

  for (const id of state.ids) {
    const item = state.catalog[id];
    const card = createModelCard(item);
    const chip = createFrameChip(item);
    els.models.append(card);
    els.frameQuick.append(chip);
    state.refs.set(id, { card, chip });
  }

  updateFrameSelectionUI();
}

function updateFrameSelectionUI() {
  for (const [id, refs] of state.refs) {
    const active = id === state.activeId;
    refs.card.classList.toggle('is-active', active);
    refs.card.setAttribute('aria-pressed', active ? 'true' : 'false');
    refs.chip.classList.toggle('is-active', active);
    refs.chip.setAttribute('aria-pressed', active ? 'true' : 'false');
  }

  const item = state.activeId ? state.catalog[state.activeId] : null;
  els.selectedFrameName.textContent = item
    ? `${item.title}${item.material ? ` · ${item.material}` : ''}`
    : 'Оправка не выбрана';
  els.selectedShopsBtn.disabled = !item;
}

function applyCatalog(catalog) {
  const previous = state.activeId;
  state.catalog = catalog;
  state.ids = Object.keys(catalog);
  state.activeId = state.ids.includes(previous) ? previous : state.ids[0] || null;
  state.loadingCatalog = false;

  renderCatalog();
  renderStores();
  updateControlsUI();
  renderStage();
}

async function loadCatalog() {
  let raw = null;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch(CATALOG_URL, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    raw = await response.json();
  } catch (error) {
    console.warn('[OCHI] Не удалось загрузить data/stores.json, использую резервный каталог:', error);
  } finally {
    window.clearTimeout(timer);
  }

  let catalog = normalizeCatalog(raw);
  if (Object.keys(catalog).length === 0) {
    catalog = normalizeCatalog(FALLBACK_CATALOG);
  }
  applyCatalog(catalog);
}

function selectGlasses(id) {
  if (state.loading || state.photoBusy) return;
  if (!state.catalog[id] || id === state.activeId) return;

  state.activeId = id;
  state.error = null;
  clearResult();

  renderStores();
  updateFrameSelectionUI();
  updateResultStale();
  updateControlsUI();
  renderStage();
}

/* ---------- Фото и превью ---------- */

function loadImageElement(url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;
    const timer = window.setTimeout(() => finish(new Error('image-timeout')), timeoutMs);

    function finish(error) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      if (error) {
        img.src = '';
        reject(error);
      } else {
        resolve(img);
      }
    }

    img.decoding = 'async';
    img.onload = () => finish(null);
    img.onerror = () => finish(new Error('image-load'));
    img.src = url;
  });
}

function preparePhoto(source, name) {
  const sourceWidth = source.naturalWidth || source.width;
  const sourceHeight = source.naturalHeight || source.height;
  if (!sourceWidth || !sourceHeight) throw new Error('empty-image');

  const maxSide = getMaxImageSide();
  const ratio = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * ratio));
  const height = Math.max(1, Math.round(sourceHeight * ratio));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('canvas-unavailable');

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);

  return {
    dataUrl: canvas.toDataURL('image/jpeg', getJpegQuality()),
    width,
    height,
    name: name || 'photo.jpg'
  };
}

function setPhotoFromSource(source, name) {
  const prepared = preparePhoto(source, name);
  cancelActiveRequest();
  clearResult();

  state.photo = prepared;
  state.error = null;

  els.sourceImage.src = prepared.dataUrl;
  els.beforeImage.src = prepared.dataUrl;
  applyMediaAspect();

  clearPhotoNotice();
  updateControlsUI();
  updateResultStale();
  renderStage();
  scrollStageIntoView();
}

function showPhotoNotice(text, reveal = false) {
  els.photoNotice.textContent = text || '';
  els.photoNotice.hidden = !text;
  if (text && reveal) {
    els.photoNotice.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'nearest'
    });
  }
}

function clearPhotoNotice() {
  els.photoNotice.textContent = '';
  els.photoNotice.hidden = true;
}

async function handleFile(file) {
  if (!file || state.photoBusy || state.loading) return;

  clearPhotoNotice();

  if (file.size > MAX_UPLOAD_BYTES) {
    showPhotoNotice('Файл больше 25 МБ. Выберите фотографию поменьше.', true);
    return;
  }

  if (file.type && !file.type.startsWith('image/')) {
    showPhotoNotice('Это не изображение. Выберите JPG, PNG или WebP.', true);
    return;
  }

  state.photoBusy = true;
  updateControlsUI();

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await loadImageElement(objectUrl);
    setPhotoFromSource(image, file.name);
  } catch (error) {
    console.error('[OCHI] Не удалось прочитать фото:', error);
    showPhotoNotice('Не удалось открыть фото. Попробуйте JPG, PNG или WebP.', true);
  } finally {
    URL.revokeObjectURL(objectUrl);
    state.photoBusy = false;
    updateControlsUI();
  }
}

function onPhotoSelected() {
  const file = els.photoInput.files && els.photoInput.files[0];
  els.photoInput.value = '';
  if (file) {
    void handleFile(file);
  }
}

function scrollStageIntoView() {
  if (!els.stagePanel) return;
  els.stagePanel.scrollIntoView({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    block: 'start'
  });
}

/* ---------- Состояние интерфейса ---------- */

function isResultStale() {
  const result = state.result;
  if (!result) return false;
  return (
    result.glassesId !== state.activeId ||
    result.angleHint !== getAngleHint() ||
    result.styleNote !== els.styleNote.value.trim()
  );
}

function updateResultStale() {
  els.resultStale.hidden = !(state.result && isResultStale());
}

function updatePhotoHint() {
  if (state.photoBusy) {
    els.photoHint.textContent = 'Обрабатываем фото…';
  } else if (state.photo) {
    els.photoHint.textContent = `Фото ${state.photo.width}×${state.photo.height} · готово к отправке.`;
  } else {
    els.photoHint.textContent = 'JPG, PNG или WebP · до 25 МБ. Подойдёт анфас, 3/4 и профиль.';
  }
}

function updateControlsUI() {
  const busy = state.loading || state.photoBusy;
  const hasPhoto = Boolean(state.photo);
  const hasFrame = Boolean(state.activeId && state.catalog[state.activeId]);

  for (const button of els.photoActions) {
    button.disabled = busy;
  }
  els.photoInput.disabled = busy;

  for (const refs of state.refs.values()) {
    refs.card.disabled = busy;
    refs.chip.disabled = busy;
  }

  els.angleSelect.disabled = state.loading;
  els.styleNote.disabled = state.loading;
  els.generateBtn.disabled = state.loading || state.photoBusy || !hasPhoto || !hasFrame;
  els.generateBtn.setAttribute('aria-busy', state.loading ? 'true' : 'false');
  els.generateBtn.textContent = state.loading ? 'Подбираем посадку…' : 'Примерить';

  updatePhotoHint();

  let note = 'Фото готово к отправке.';
  if (state.loading) note = 'Подбираем посадку…';
  else if (state.photoBusy) note = 'Обрабатываем фото…';
  else if (!hasPhoto) note = 'Сначала добавьте фото.';
  else if (!hasFrame) note = 'Выберите оправу.';
  else if (state.error) note = 'Проверьте сообщение и попробуйте снова.';
  else if (state.result && isResultStale()) note = 'Параметры изменились — нажмите «Примерить».';
  else if (state.result) note = 'Результат готов. Можно скачать или изменить параметры.';
  els.generateNote.textContent = note;
}

function renderStage() {
  const hasPhoto = Boolean(state.photo);
  const showResult = Boolean(state.result) && !state.loading && !state.error;

  els.stageEmpty.hidden = hasPhoto;
  els.mediaFrame.hidden = !hasPhoto;

  if (!hasPhoto) {
    els.compareToolbar.hidden = true;
    els.resultStale.hidden = true;
    return;
  }

  els.sourceImage.hidden = showResult;
  els.sourceBadge.hidden = showResult;
  els.compare.hidden = !showResult;
  els.stageLoading.hidden = !state.loading;
  els.stageError.hidden = !(state.error && !state.loading);
  els.compareToolbar.hidden = !showResult;

  if (state.error && !state.loading) {
    els.errorText.textContent = state.error.message;
  }

  els.mediaFrame.setAttribute('aria-busy', state.loading ? 'true' : 'false');

  if (showResult) {
    updateResultStale();
  } else {
    els.resultStale.hidden = true;
  }
}

function clearResult() {
  if (state.result?.revoke) {
    URL.revokeObjectURL(state.result.imageUrl);
  }
  state.result = null;
  els.afterImage.removeAttribute('src');
  els.compare.hidden = true;
  els.resultStale.hidden = true;
  if (state.photo) {
    els.beforeImage.src = state.photo.dataUrl;
    els.sourceImage.src = state.photo.dataUrl;
    applyMediaAspect();
  }
}

/* ---------- Сравнение ---------- */

function setCompare(value) {
  const next = clamp(Math.round(Number(value) || 0), 0, 100);
  state.compare = next;
  els.compare.style.setProperty('--compare', `${next}%`);
  els.compareHandle.setAttribute('aria-valuenow', String(next));
  els.compareHandle.setAttribute('aria-valuetext', `${next}%`);
}

function updateCompareViewUI() {
  for (const button of els.compareViewButtons) {
    const active = button.dataset.compareView === state.compareView;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function applyMediaAspect() {
  if (!state.photo) return;
  const sourceAspect = state.photo.width / state.photo.height;
  const sideBySide = state.compareView === 'side' && Boolean(state.result);
  els.mediaFrame.style.aspectRatio = sideBySide
    ? String(sourceAspect * 2)
    : `${state.photo.width} / ${state.photo.height}`;
}

function setCompareView(view) {
  if (!['before', 'after', 'slider', 'side'].includes(view)) return;
  state.compareView = view;
  els.compare.dataset.view = view;
  els.compareHandle.tabIndex = view === 'slider' ? 0 : -1;
  applyMediaAspect();
  updateCompareViewUI();

  if (view !== 'slider') {
    state.compareDragging = false;
    state.comparePointerId = null;
  }
}

function updateCompareFromClientX(clientX) {
  const rect = els.compare.getBoundingClientRect();
  if (!rect.width) return;
  setCompare(((clientX - rect.left) / rect.width) * 100);
}

function onComparePointerDown(event) {
  if (state.compareView !== 'slider' || !state.result) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;

  state.compareDragging = true;
  state.comparePointerId = event.pointerId;
  try {
    els.compare.setPointerCapture(event.pointerId);
  } catch {
    /* pointer capture не критичен */
  }
  updateCompareFromClientX(event.clientX);
}

function onComparePointerMove(event) {
  if (!state.compareDragging || event.pointerId !== state.comparePointerId) return;
  updateCompareFromClientX(event.clientX);
}

function onComparePointerEnd(event) {
  if (!state.compareDragging || event.pointerId !== state.comparePointerId) return;
  state.compareDragging = false;
  state.comparePointerId = null;
  try {
    if (els.compare.hasPointerCapture(event.pointerId)) {
      els.compare.releasePointerCapture(event.pointerId);
    }
  } catch {
    /* уже отпущен */
  }
}

function onCompareHandleKeydown(event) {
  if (state.compareView !== 'slider') return;

  const step = event.shiftKey ? 10 : 2;
  let next = null;

  if (event.key === 'ArrowLeft') next = state.compare - step;
  else if (event.key === 'ArrowRight') next = state.compare + step;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = 100;
  else return;

  event.preventDefault();
  setCompare(next);
}

/* ---------- AI-запрос ---------- */

function buildTryonUserPrompt(item, angleHint, styleNote) {
  const angle = ANGLE_INSTRUCTIONS[angleHint] || ANGLE_INSTRUCTIONS.auto;
  const notes = styleNote.trim();
  const material = item.material ? `, material: ${item.material}` : '';

  return [
    `Use the user's portrait as the base photo and the reference eyewear image for glassesId "${item.id}" (${item.title}${material}) as the frame to place.`,
    `Head angle hint: ${angle}.`,
    notes ? `Additional user request: ${notes}` : 'Additional user request: none.',
    'Return one edited portrait that matches the input photo aspect ratio and resolution as closely as possible.'
  ].join('\n');
}

function buildTryonPayload() {
  const item = state.catalog[state.activeId];
  const angleHint = getAngleHint();
  const styleNote = els.styleNote.value.trim();

  return {
    userImage: state.photo.dataUrl,
    glassesId: state.activeId,
    angleHint,
    styleNote,
    systemPrompt: TRYON_SYSTEM_PROMPT,
    userPrompt: buildTryonUserPrompt(item, angleHint, styleNote)
  };
}

function extractErrorMessage(data) {
  const raw = data?.error ?? data?.message ?? data?.detail;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object' && typeof raw.message === 'string' && raw.message.trim()) {
    return raw.message.trim();
  }
  return '';
}

async function readErrorInfo(response) {
  let serverMessage = '';
  let code = '';
  try {
    const text = await response.text();
    if (text) {
      try {
        const data = JSON.parse(text);
        serverMessage = extractErrorMessage(data);
        if (data && typeof data.code === 'string') code = data.code;
      } catch {
        serverMessage = text.trim().slice(0, 300);
      }
    }
  } catch {
    /* тело ответа может быть недоступно */
  }

  const status = response.status;
  const retryAfter = Number(response.headers.get('retry-after'));
  let message;

  if (status === 413) {
    message = 'Фото слишком большое для сервиса. Попробуйте фотографию поменьше.';
  } else if (status === 415) {
    message = 'Сервис не поддерживает формат этого фото. Используйте JPG, PNG или WebP.';
  } else if (status === 429) {
    message =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? `Слишком много запросов. Повторите через ${Math.ceil(retryAfter)} с.`
        : 'Слишком много запросов. Подождите немного и нажмите «Повторить».';
  } else if (status === 401 || status === 403) {
    message = 'Сервис примерки отклонил запрос. Проверьте настройки backend-прокси.';
  } else if (status === 404) {
    message = 'Сервис примерки не найден (404). Проверьте tryOnEndpoint.';
  } else if (status === 408 || status === 504) {
    message = 'Сервис не ответил вовремя. Попробуйте ещё раз.';
  } else if (status >= 500) {
    message = 'Сервис временно недоступен. Попробуйте позже.';
  } else if (status >= 400) {
    message = serverMessage || 'Сервис отклонил запрос. Проверьте фото и параметры.';
  } else {
    message = `Сервис вернул ошибку ${status}.`;
  }

  return { message, code: code || `http_${status}`, status };
}

function extractImageCandidate(value, depth = 0) {
  if (!value || depth > 4) return null;

  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^(?:data:image\/|blob:|https?:\/\/)/i.test(text)) return text;
    if (/^(?:\/|\.{1,2}\/)/.test(text)) return text;
    if (/\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i.test(text)) return text;
    if (text.length > 80 && /^[A-Za-z0-9+/=\s]+$/.test(text)) return text;
    return null;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      const candidate = extractImageCandidate(entry, depth + 1);
      if (candidate) return candidate;
    }
    return null;
  }

  if (typeof value === 'object') {
    const preferredKeys = [
      'image',
      'resultImage',
      'result_image',
      'output',
      'imageUrl',
      'image_url',
      'url',
      'dataUrl',
      'data_url',
      'b64_json',
      'base64'
    ];

    for (const key of preferredKeys) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const candidate = extractImageCandidate(value[key], depth + 1);
        if (candidate) return candidate;
      }
    }

    for (const key of ['data', 'result', 'results', 'images', 'outputs']) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const candidate = extractImageCandidate(value[key], depth + 1);
        if (candidate) return candidate;
      }
    }
  }

  return null;
}

function resolveImageCandidate(candidate, data) {
  const text = String(candidate).trim();
  if (!text) return null;

  if (/^(?:data:image\/|blob:|https?:\/\/)/i.test(text)) return text;

  if (/^(?:\/|\.{1,2}\/)/.test(text) || /\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i.test(text)) {
    try {
      return new URL(text, document.baseURI).href;
    } catch {
      return null;
    }
  }

  if (/^[A-Za-z0-9+/=\s]+$/.test(text)) {
    const rawMime = data?.mimeType || data?.mime || data?.contentType || data?.content_type;
    const mime = typeof rawMime === 'string' && /^image\//i.test(rawMime) ? rawMime : 'image/png';
    return `data:${mime};base64,${text.replace(/\s+/g, '')}`;
  }

  return null;
}

function mimeFromImageUrl(url, fallback = 'image/jpeg') {
  const match = /^data:(image\/[^;,]+)/i.exec(url);
  if (match) return match[1].toLowerCase();
  const extension = /\.(png|jpe?g|webp|gif)(?:[?#].*)?$/i.exec(url);
  if (extension) {
    const ext = extension[1].toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    return 'image/jpeg';
  }
  return fallback;
}

async function requestTryOn(payload, signal) {
  const response = await fetch(getEndpoint(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, image/*'
    },
    body: JSON.stringify(payload),
    signal
  });

  if (!response.ok) {
    const info = await readErrorInfo(response);
    throw new TryOnError(info.message, info.code, info.status);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (contentType.startsWith('image/')) {
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    try {
      await loadImageElement(objectUrl);
    } catch {
      URL.revokeObjectURL(objectUrl);
      throw new TryOnError('Сервис вернул повреждённое изображение. Попробуйте ещё раз.', 'bad_image');
    }
    return {
      imageUrl: objectUrl,
      revoke: true,
      mime: blob.type || contentType.split(';')[0] || 'image/png'
    };
  }

  let data;
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new TryOnError(
      'Сервис вернул неожиданный ответ. Проверьте формат ответа backend-прокси.',
      'bad_response'
    );
  }

  if (!data || typeof data !== 'object') {
    throw new TryOnError('Сервис вернул пустой ответ. Попробуйте ещё раз.', 'empty_response');
  }

  const candidate = extractImageCandidate(data);
  if (!candidate) {
    const message = extractErrorMessage(data);
    throw new TryOnError(
      message || 'Сервис не прислал изображение. Проверьте формат ответа backend-прокси.',
      typeof data.code === 'string' ? data.code : 'no_image'
    );
  }

  const imageUrl = resolveImageCandidate(candidate, data);
  if (!imageUrl) {
    throw new TryOnError('Сервис вернул изображение в неизвестном формате.', 'bad_image');
  }

  try {
    await loadImageElement(imageUrl);
  } catch {
    if (imageUrl.startsWith('blob:')) URL.revokeObjectURL(imageUrl);
    throw new TryOnError('Сервис вернул повреждённое изображение. Попробуйте ещё раз.', 'bad_image');
  }

  return {
    imageUrl,
    revoke: false,
    mime: mimeFromImageUrl(imageUrl, typeof data.mimeType === 'string' ? data.mimeType : 'image/jpeg')
  };
}

function mapRequestError(error) {
  if (error instanceof TryOnError) {
    return { message: error.message, code: error.code };
  }
  if (error instanceof TypeError) {
    return {
      message:
        'Не удалось связаться с сервисом примерки. Проверьте интернет, адрес tryOnEndpoint и CORS на backend.',
      code: 'network'
    };
  }
  return {
    message: 'Не удалось выполнить примерку. Попробуйте ещё раз.',
    code: 'unknown'
  };
}

function cancelActiveRequest() {
  const request = state.activeRequest;
  if (!request) return;

  request.canceled = true;
  request.controller.abort();
  state.activeRequest = null;

  if (state.loading) {
    state.requestSeq += 1;
    state.loading = false;
    state.error = null;
    updateControlsUI();
    renderStage();
  }
}

async function generateTryOn() {
  if (state.loading || state.photoBusy) return;
  if (!state.photo) {
    showPhotoNotice('Сначала добавьте фото.', true);
    updateControlsUI();
    return;
  }

  const item = state.catalog[state.activeId];
  if (!item) {
    updateControlsUI();
    return;
  }

  cancelActiveRequest();
  clearResult();

  state.error = null;
  state.loading = true;

  const requestId = ++state.requestSeq;
  const controller = new AbortController();
  const request = {
    id: requestId,
    controller,
    canceled: false,
    timedOut: false
  };
  state.activeRequest = request;

  const payload = buildTryonPayload();
  updateControlsUI();
  renderStage();
  scrollStageIntoView();

  const timeoutId = window.setTimeout(() => {
    if (state.activeRequest !== request) return;
    request.timedOut = true;
    controller.abort();
  }, getRequestTimeout());

  try {
    const result = await requestTryOn(payload, controller.signal);

    if (request.id !== state.requestSeq || request.canceled) {
      if (result.revoke) URL.revokeObjectURL(result.imageUrl);
      return;
    }

    state.loading = false;
    state.error = null;
    state.result = {
      ...result,
      glassesId: state.activeId,
      angleHint: payload.angleHint,
      styleNote: payload.styleNote,
      createdAt: Date.now()
    };

    if (state.photo) els.beforeImage.src = state.photo.dataUrl;
    els.afterImage.src = state.result.imageUrl;

    setCompare(50);
    setCompareView('slider');
    updateControlsUI();
    renderStage();
    updateResultStale();
  } catch (error) {
    if (request.id !== state.requestSeq || request.canceled) return;

    state.loading = false;
    if (request.timedOut || error?.name === 'AbortError') {
      state.error = {
        message: 'Сервис не ответил вовремя. Попробуйте ещё раз.',
        code: 'timeout'
      };
    } else {
      state.error = mapRequestError(error);
    }

    console.error('[OCHI] Ошибка запроса примерки:', error);
    updateControlsUI();
    renderStage();
  } finally {
    window.clearTimeout(timeoutId);
    if (state.activeRequest === request) state.activeRequest = null;
  }
}

function extensionFromMime(mime) {
  if (/png/i.test(mime)) return 'png';
  if (/webp/i.test(mime)) return 'webp';
  if (/gif/i.test(mime)) return 'gif';
  return 'jpg';
}

function triggerDownload(href, filename) {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
}

async function downloadResult() {
  const result = state.result;
  if (!result) return;

  const extension = extensionFromMime(result.mime || mimeFromImageUrl(result.imageUrl));
  const filename = `ochi-${result.glassesId}-${Date.now()}.${extension}`;

  if (result.imageUrl.startsWith('data:') || result.imageUrl.startsWith('blob:')) {
    triggerDownload(result.imageUrl, filename);
    return;
  }

  try {
    const response = await fetch(result.imageUrl, { mode: 'cors' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    triggerDownload(objectUrl, filename);
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  } catch {
    window.open(result.imageUrl, '_blank', 'noopener,noreferrer');
  }
}

/* ---------- Геолокация и шторка ---------- */

function mapsRouteUrl(store) {
  if (store.lat !== null && store.lng !== null) {
    const destination = encodeURIComponent(`${store.lat},${store.lng}`);
    return `https://www.google.com/maps/dir/?api=1&destination=${destination}`;
  }
  const query = [store.name, store.address].filter(Boolean).join(', ');
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

function geolocationErrorMessage(error) {
  switch (error?.code) {
    case 1:
      return 'Доступ к геопозиции запрещён. Разрешите его в настройках браузера.';
    case 2:
      return 'Не удалось определить местоположение.';
    case 3:
      return 'Не удалось определить местоположение за отведённое время.';
    default:
      return 'Не удалось получить геопозицию.';
  }
}

function updateGeoUI() {
  const hasGeolocation = Boolean(navigator.geolocation);
  els.geoBtn.disabled = state.geoBusy || !hasGeolocation;
  els.geoBtn.textContent = state.geoBusy
    ? 'Определяем…'
    : state.userCoords
      ? 'Обновить геопозицию'
      : 'Учитывать мою геопозицию';

  let text = '';
  let tone = '';

  if (state.geoBusy) {
    text = 'Определяем местоположение…';
  } else if (state.geoError) {
    text = state.geoError;
    tone = 'error';
  } else if (state.userCoords) {
    text = 'Геопозиция определена: расстояния посчитаны по прямой.';
    tone = 'ok';
  } else if (els.sortSelect.value === 'distance') {
    text = 'Чтобы сортировать по расстоянию, включите геопозицию.';
    tone = 'warn';
  } else if (!hasGeolocation) {
    text = 'Браузер не поддерживает геолокацию.';
    tone = 'warn';
  } else {
    text = 'Включите геопозицию, чтобы видеть расстояние до магазинов.';
  }

  els.geoStatus.textContent = text;
  els.geoStatus.dataset.tone = tone;
}

function createStoreItem(store) {
  const item = createElement('li', 'store-item');
  const main = createElement('div', 'store-main');
  const head = createElement('div', 'store-head');

  head.append(createElement('strong', 'store-name', store.name));
  if (Number.isFinite(store.price)) {
    head.append(createElement('span', 'store-price', `${formatPrice(store.price)} сом`));
  }
  main.append(head);

  const sub = createElement('div', 'store-sub');
  if (store.address) sub.append(createElement('span', 'store-address', store.address));
  if (store.dist !== null) {
    sub.append(createElement('span', 'store-distance', formatDistance(store.dist)));
  }
  if (sub.childElementCount) main.append(sub);

  const link = createElement('a', 'store-route', 'Маршрут');
  link.href = mapsRouteUrl(store);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', `Маршрут до магазина «${store.name}» в Google Maps`);

  item.append(main, link);
  return item;
}

function renderStores() {
  const item = state.activeId ? state.catalog[state.activeId] : null;

  if (!item) {
    els.drawerTitle.textContent = 'Где купить';
    els.drawerMeta.textContent = 'Выберите оправу';
    els.storeList.replaceChildren(
      createElement('li', 'store-empty', 'Сначала выберите оправу в каталоге.')
    );
    updateGeoUI();
    return;
  }

  const mode = els.sortSelect.value;
  const rows = item.stores.map((store) => {
    const hasCoords = store.lat !== null && store.lng !== null;
    const dist =
      state.userCoords && hasCoords
        ? haversineKm(state.userCoords.lat, state.userCoords.lng, store.lat, store.lng)
        : null;
    const price = store.price ?? Infinity;
    const score =
      mode === 'smart' ? price + (dist === null ? 0 : dist * SMART_KM_COST) : 0;
    return { ...store, dist, price, score };
  });

  const byName = (a, b) => a.name.localeCompare(b.name, 'ru');
  const byPrice = (a, b) => (a.price === b.price ? 0 : a.price < b.price ? -1 : 1);
  const byDistance = (a, b) => {
    const left = a.dist ?? Infinity;
    const right = b.dist ?? Infinity;
    return left === right ? 0 : left < right ? -1 : 1;
  };

  rows.sort((a, b) => {
    if (mode === 'price') return byPrice(a, b) || byDistance(a, b) || byName(a, b);
    if (mode === 'distance') return byDistance(a, b) || byPrice(a, b) || byName(a, b);
    return a.score - b.score || byPrice(a, b) || byDistance(a, b) || byName(a, b);
  });

  const count = rows.length;
  els.drawerTitle.textContent = 'Где купить';
  els.drawerMeta.textContent = count
    ? `${item.title} · ${count} ${plural(count, 'магазин', 'магазина', 'магазинов')}`
    : item.title;

  els.storeList.replaceChildren();
  if (!count) {
    els.storeList.append(
      createElement('li', 'store-empty', 'Для этой оправы пока нет магазинов. Загляните позже.')
    );
  } else {
    for (const store of rows) els.storeList.append(createStoreItem(store));
  }

  updateGeoUI();
}

function requestGeolocation() {
  if (state.geoBusy) return;

  if (!navigator.geolocation) {
    state.geoError = 'Браузер не поддерживает геолокацию.';
    updateGeoUI();
    return;
  }

  state.geoBusy = true;
  state.geoError = '';
  updateGeoUI();

  navigator.geolocation.getCurrentPosition(
    (position) => {
      state.geoBusy = false;
      state.geoError = '';
      state.userCoords = {
        lat: position.coords.latitude,
        lng: position.coords.longitude
      };
      renderStores();
    },
    (error) => {
      state.geoBusy = false;
      state.geoError = geolocationErrorMessage(error);
      renderStores();
    },
    { enableHighAccuracy: false, timeout: 12000, maximumAge: 300000 }
  );
}

/* ---------- Модальные окна и фокус ---------- */

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), select:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

function trapFocus(event, container) {
  if (event.key !== 'Tab') return;

  const focusable = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (node) => node.offsetParent !== null
  );
  if (!focusable.length) return;

  const first = focusable[0];
  const last = focusable[focusable.length - 1];

  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function syncBodyLock() {
  document.body.classList.toggle('is-locked', state.drawerOpen || state.selfieOpen);
}

function updateDrawerTriggers() {
  for (const button of document.querySelectorAll('[aria-controls="drawer"]')) {
    button.setAttribute('aria-expanded', state.drawerOpen ? 'true' : 'false');
  }
}

function openDrawer(trigger) {
  if (state.drawerOpen) return;

  state.drawerOpen = true;
  state.drawerTrigger = trigger || document.activeElement;

  renderStores();
  els.drawer.hidden = false;
  els.drawerBackdrop.hidden = false;
  syncBodyLock();
  updateDrawerTriggers();

  window.requestAnimationFrame(() => {
    if (state.drawerOpen) els.closeDrawer.focus({ preventScroll: true });
  });
}

function closeDrawer() {
  if (!state.drawerOpen) return;

  state.drawerOpen = false;
  els.drawer.hidden = true;
  els.drawerBackdrop.hidden = true;
  syncBodyLock();
  updateDrawerTriggers();

  const trigger = state.drawerTrigger;
  state.drawerTrigger = null;
  if (trigger && typeof trigger.focus === 'function' && trigger.isConnected) {
    trigger.focus({ preventScroll: true });
  }
}

/* ---------- Селфи-камера ---------- */

function cameraErrorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Доступ к камере запрещён. Разрешите его в настройках браузера или загрузите фото файлом.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'Камера не найдена. Загрузите фото файлом.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Камера уже используется другим приложением.';
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'Не удалось подобрать параметры камеры.';
    default:
      return 'Не удалось запустить камеру. Загрузите фото файлом.';
  }
}

async function getUserMediaStream() {
  const attempts = [
    {
      audio: false,
      video: {
        facingMode: { ideal: 'user' },
        width: { ideal: 1280 },
        frameRate: { ideal: 30 }
      }
    },
    { audio: false, video: { facingMode: 'user' } },
    { audio: false, video: true }
  ];

  let lastError = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
      lastError = error;
      if (
        error?.name === 'NotAllowedError' ||
        error?.name === 'SecurityError' ||
        error?.name === 'NotFoundError' ||
        error?.name === 'DevicesNotFoundError'
      ) {
        break;
      }
    }
  }
  throw lastError || new Error('camera-unavailable');
}

function stopSelfieStream() {
  const stream = state.selfieStream;
  state.selfieStream = null;
  state.selfieReady = false;

  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
  }

  els.selfieVideo.pause();
  els.selfieVideo.srcObject = null;
}

function updateSelfieUI() {
  const ready = Boolean(
    state.selfieOpen &&
      state.selfieReady &&
      !state.selfieStarting &&
      !state.selfieError
  );

  els.selfieShot.disabled = !ready;
  els.selfieUploadFallback.hidden = !state.selfieError;

  if (state.selfieError) {
    els.selfieStatus.hidden = false;
    els.selfieSpinner.hidden = true;
    els.selfieStatusText.textContent = state.selfieError;
  } else if (state.selfieStarting) {
    els.selfieStatus.hidden = false;
    els.selfieSpinner.hidden = false;
    els.selfieStatusText.textContent = 'Запускаем камеру…';
  } else if (!state.selfieReady) {
    els.selfieStatus.hidden = false;
    els.selfieSpinner.hidden = false;
    els.selfieStatusText.textContent = 'Готовим предпросмотр…';
  } else {
    els.selfieStatus.hidden = true;
  }
}

async function startSelfieStream(session) {
  state.selfieStarting = true;
  state.selfieError = '';
  updateSelfieUI();

  let stream;
  try {
    stream = await getUserMediaStream();
  } catch (error) {
    if (session !== state.selfieSession) return;
    state.selfieStarting = false;
    state.selfieError = cameraErrorMessage(error);
    updateSelfieUI();
    return;
  }

  if (session !== state.selfieSession || !state.selfieOpen) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }

  state.selfieStarting = false;
  state.selfieError = '';
  state.selfieReady = false;
  state.selfieStream = stream;

  const track = stream.getVideoTracks()[0];
  if (track) {
    track.addEventListener(
      'ended',
      () => {
        if (state.selfieStream !== stream) return;
        state.selfieError = 'Камера была отключена.';
        stopSelfieStream();
        updateSelfieUI();
      },
      { once: true }
    );
  }

  els.selfieVideo.muted = true;
  els.selfieVideo.playsInline = true;
  els.selfieVideo.srcObject = stream;

  try {
    await els.selfieVideo.play();
  } catch (error) {
    if (session !== state.selfieSession || !state.selfieOpen) return;
    state.selfieError = 'Не удалось запустить предпросмотр камеры.';
    state.selfieStarting = false;
    stopSelfieStream();
    updateSelfieUI();
    return;
  }

  if (session !== state.selfieSession || !state.selfieOpen) return;

  if (els.selfieVideo.videoWidth > 0) {
    state.selfieReady = true;
  }
  updateSelfieUI();
}

function onSelfieMetadata() {
  if (!state.selfieOpen) return;
  if (els.selfieVideo.videoWidth > 0 && state.selfieStream) {
    state.selfieReady = true;
    updateSelfieUI();
  }
}

function openSelfie(trigger) {
  if (state.selfieOpen || state.loading || state.photoBusy) return;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    // Без камеры остаётся нативный input с capture="user".
    els.photoInput.click();
    return;
  }

  state.selfieOpen = true;
  state.selfieTrigger = trigger || document.activeElement;
  state.selfieSession += 1;
  state.selfieError = '';
  state.selfieStarting = true;
  state.selfieReady = false;

  els.selfieVideo.srcObject = null;
  els.selfieModal.hidden = false;
  els.selfieBackdrop.hidden = false;
  syncBodyLock();
  updateSelfieUI();

  window.requestAnimationFrame(() => {
    if (state.selfieOpen) els.closeSelfie.focus({ preventScroll: true });
  });

  void startSelfieStream(state.selfieSession);
}

function closeSelfie() {
  if (!state.selfieOpen) return;

  state.selfieSession += 1;
  state.selfieOpen = false;
  state.selfieStarting = false;
  state.selfieError = '';

  stopSelfieStream();

  els.selfieModal.hidden = true;
  els.selfieBackdrop.hidden = true;
  syncBodyLock();
  updateSelfieUI();

  const trigger = state.selfieTrigger;
  state.selfieTrigger = null;
  if (trigger && typeof trigger.focus === 'function' && trigger.isConnected) {
    trigger.focus({ preventScroll: true });
  }
}

function captureSelfie() {
  if (!state.selfieOpen || !state.selfieReady || state.selfieError) return;

  const video = els.selfieVideo;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return;

  const viewRect = els.selfieView.getBoundingClientRect();
  const viewAspect = viewRect.width / viewRect.height;
  if (!Number.isFinite(viewAspect) || viewAspect <= 0) return;

  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;

  if (vw / vh > viewAspect) {
    sw = vh * viewAspect;
    sx = (vw - sw) / 2;
  } else {
    sh = vw / viewAspect;
    sy = (vh - sh) / 2;
  }

  const width = Math.max(1, Math.round(sw));
  const height = Math.max(1, Math.round(sh));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext('2d');
  if (!context) {
    closeSelfie();
    showPhotoNotice('Не удалось сделать снимок. Загрузите фото файлом.', true);
    return;
  }

  try {
    context.translate(width, 0);
    context.scale(-1, 1);
    context.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);
    context.setTransform(1, 0, 0, 1, 0, 0);
  } catch (error) {
    console.error('[OCHI] Не удалось захватить кадр:', error);
    closeSelfie();
    showPhotoNotice('Не удалось сделать снимок. Попробуйте ещё раз или загрузите фото файлом.', true);
    return;
  }

  closeSelfie();

  try {
    setPhotoFromSource(canvas, 'selfie.jpg');
  } catch (error) {
    console.error('[OCHI] Не удалось обработать селфи:', error);
    showPhotoNotice('Не удалось обработать снимок. Попробуйте ещё раз.', true);
    updateControlsUI();
  }
}

/* ---------- События ---------- */

function onSettingsChanged() {
  if (state.loading) return;
  if (state.error) state.error = null;
  updateResultStale();
  updateControlsUI();
  renderStage();
}

function bindEvents() {
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest('[data-action]');
    if (!trigger || trigger.disabled) return;

    if (trigger.dataset.action === 'upload') {
      els.photoInput.click();
    } else if (trigger.dataset.action === 'selfie') {
      openSelfie(trigger);
    }
  });

  els.photoInput.addEventListener('change', onPhotoSelected);

  els.generateBtn.addEventListener('click', () => {
    void generateTryOn();
  });
  els.retryBtn.addEventListener('click', () => {
    void generateTryOn();
  });
  els.cancelBtn.addEventListener('click', cancelActiveRequest);

  els.angleSelect.addEventListener('change', onSettingsChanged);
  els.styleNote.addEventListener('input', onSettingsChanged);

  els.compareViewButtons.forEach((button) => {
    button.addEventListener('click', () => setCompareView(button.dataset.compareView));
  });

  els.compare.addEventListener('pointerdown', onComparePointerDown);
  els.compare.addEventListener('pointermove', onComparePointerMove);
  els.compare.addEventListener('pointerup', onComparePointerEnd);
  els.compare.addEventListener('pointercancel', onComparePointerEnd);
  els.compare.addEventListener('lostpointercapture', onComparePointerEnd);
  els.compareHandle.addEventListener('keydown', onCompareHandleKeydown);

  els.downloadBtn.addEventListener('click', () => {
    void downloadResult();
  });

  els.shopsNavBtn.addEventListener('click', (event) => openDrawer(event.currentTarget));
  els.selectedShopsBtn.addEventListener('click', (event) => openDrawer(event.currentTarget));
  els.closeDrawer.addEventListener('click', closeDrawer);
  els.drawerBackdrop.addEventListener('click', closeDrawer);
  els.drawer.addEventListener('keydown', (event) => trapFocus(event, els.drawer));
  els.sortSelect.addEventListener('change', renderStores);
  els.geoBtn.addEventListener('click', requestGeolocation);

  els.closeSelfie.addEventListener('click', closeSelfie);
  els.selfieCancel.addEventListener('click', closeSelfie);
  els.selfieBackdrop.addEventListener('click', closeSelfie);
  els.selfieShot.addEventListener('click', captureSelfie);
  els.selfieModal.addEventListener('keydown', (event) => trapFocus(event, els.selfieModal));
  els.selfieVideo.addEventListener('loadedmetadata', onSelfieMetadata);
  els.selfieUploadFallback.addEventListener('click', () => {
    closeSelfie();
    els.photoInput.click();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.selfieOpen) {
      event.preventDefault();
      closeSelfie();
    } else if (state.drawerOpen) {
      event.preventDefault();
      closeDrawer();
    }
  });

  window.addEventListener('pagehide', () => {
    if (state.selfieOpen) closeSelfie();
  });
}

/* ---------- Старт ---------- */

async function init() {
  bindEvents();

  // На устройствах с getUserMedia «Загрузить фото» открывает выбор файла,
  // а камерой занимается отдельный режим «Сделать селфи». На старых
  // браузерах без getUserMedia остаётся нативный capture="user".
  if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    els.photoInput.removeAttribute('capture');
  }

  setCompare(50);
  setCompareView('slider');
  updateSelfieUI();
  updateControlsUI();
  renderStage();

  try {
    await loadCatalog();
  } catch (error) {
    console.error('[OCHI] Не удалось загрузить каталог, включаю резервный:', error);
    applyCatalog(normalizeCatalog(FALLBACK_CATALOG));
  }
}

init().catch((error) => {
  console.error('[OCHI] Критическая ошибка инициализации:', error);
  try {
    showPhotoNotice('Не удалось запустить интерфейс. Обновите страницу.', true);
  } catch {
    /* если DOM уже недоступен — остаётся только консоль */
  }
});
