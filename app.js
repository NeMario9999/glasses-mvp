import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

/* ======================================================================
   OCHI — виртуальная примерка очков.

   Важно про координаты MediaPipe:
   - facialTransformationMatrixes[0].data — column-major 4×4, ровно в том
     порядке, который ждёт THREE.Matrix4.fromArray();
   - матрица переводит canonical face (сантиметры) в metric space, где
     виртуальная камера MediaPipe стоит в (0, 0, 0) и смотрит в -Z,
     вертикальный FOV = 63°;
   - матрица посчитана для НЕзеркального кадра. Поэтому мы не зеркалим её
     вручную, а отражаем CSS-ом и <video>, и <canvas>: очки и лицо
     отражаются вместе, и поворот головы больше не «переворачивается».
   ====================================================================== */

const MEDIAPIPE_VERSION = '0.10.35';
const MEDIAPIPE_MODULE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
const MEDIAPIPE_WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;

const CATALOG_URL = new URL('./data/stores.json', document.baseURI).href;
const ASSET_BASE = new URL('./assets/', document.baseURI).href;
const FACE_MODEL_URL = new URL('./assets/face_landmarker.task', document.baseURI).href;
const FACE_OCCLUDER_URL = new URL('./assets/canonical_face_model.obj', document.baseURI).href;

/* Канонические ориентиры лица MediaPipe, см (+Y вверх, +Z к зрителю). */
const FACE = Object.freeze({
  width: 15.48619, // |x[356] - x[127]|
  eyeY: 2.624618, // (y[33] + y[133]) / 2
  eyeZ: 3.465663, // среднее z уголков глаз [33, 133, 263, 362]
  bridgeY: 3.271027, // y[168] — переносица
  bridgeZ: 5.236015 // z[168] — переносица
});

const FIT_WIDTH = 0.9; // ширина оправы = 90% ширины лица
const EYE_DROP = 0.6; // см: линзы чуть ниже линии глаз
const LENS_GAP = 0.5; // см: передняя плоскость оправы впереди переносицы
const MEDIAPIPE_VFOV = 63; // вертикальный FOV виртуальной камеры MediaPipe
const EYE_LANDMARK_IDS = [33, 133, 263, 362];
const EYE_CORRECTION_LIMIT = 6; // см — предохранитель от выбросов
const SMOOTH_POS = 0.065;
const SMOOTH_ROT = 0.06;
const SMOOTH_SCALE = 0.14;
const FACE_LOST_GRACE_MS = 250;
const FACE_MISSES_TO_LOSE = 3;
const POSE_RESET_GAP_MS = 300;

const TUNE_LIMITS = Object.freeze({
  scale: [0.6, 1.6],
  y: [-3, 3],
  z: [-2, 3]
});

const SMART_KM_COST = 250; // сом за километр в режиме «Выгодно + рядом»
const LENS_NAME_RE = /(glass|lens|mirror|линз|стекл)/i;

const FALLBACK_CATALOG = {
  'glasses-1': {
    title: 'Оправа №1',
    subtitle: 'Лёгкий металл · UV400',
    glb: 'glasses-1.glb',
    tune: { scale: 1, y: 0, z: 0 },
    stores: [
      { name: 'Оптика Центр', address: 'пр. Чуй, 120', price: 3200, lat: 42.8759, lng: 74.6036 },
      { name: 'Vistavka Eyewear', address: 'ул. Киевская, 95', price: 2750, lat: 42.8732, lng: 74.5941 }
    ]
  },
  'glasses-2': {
    title: 'Оправа №2',
    subtitle: 'Ацетат · поляризация',
    glb: 'glasses-2.glb',
    tune: { scale: 1, y: 0, z: 0 },
    stores: [
      { name: 'Оптика Центр', address: 'пр. Чуй, 120', price: 4100, lat: 42.8759, lng: 74.6036 },
      { name: 'Sun & Frame', address: 'ул. Токтогула, 140', price: 3500, lat: 42.8708, lng: 74.5912 }
    ]
  }
};

/* ---------- DOM ---------- */

const $ = (id) => document.getElementById(id);

const els = {
  video: $('camera'),
  canvas: $('gl'),
  stage: $('stage'),
  status: $('status'),
  statusText: $('statusText'),
  hint: $('hint'),
  hintTitle: $('hintTitle'),
  hintText: $('hintText'),
  hintSpinner: $('hintSpinner'),
  models: $('models'),
  camBtn: $('camBtn'),
  heroStartBtn: $('heroStartBtn'),
  stopBtn: $('stopBtn'),
  shopsNavBtn: $('shopsNavBtn'),
  heroShopsBtn: $('heroShopsBtn'),
  scaleRange: $('scaleRange'),
  heightRange: $('heightRange'),
  scaleOut: $('scaleOut'),
  heightOut: $('heightOut'),
  resetTune: $('resetTune'),
  drawer: $('drawer'),
  drawerBackdrop: $('drawerBackdrop'),
  drawerTitle: $('drawerTitle'),
  drawerMeta: $('drawerMeta'),
  closeDrawer: $('closeDrawer'),
  geoBtn: $('geoBtn'),
  geoStatus: $('geoStatus'),
  sortSelect: $('sortSelect'),
  storeList: $('storeList')
};

/* ---------- Состояние ---------- */

const state = {
  catalog: {},
  ids: [],
  activeId: null,
  tunes: new Map(),
  loaded: new Map(),
  pending: new Map(),
  failed: new Set(),
  buttons: new Map(),
  token: 0,
  modelLoading: true,
  modelError: false,
  placement: null,
  userCoords: null,
  geoBusy: false,
  geoError: '',
  drawerOpen: false,
  drawerTrigger: null
};

const cam = {
  active: false,
  starting: false,
  ready: false,
  stream: null,
  runId: 0,
  raf: 0,
  lastVideoTime: -1,
  lastSeenAt: 0,
  faceFound: false,
  missCount: 0,
  trackingError: false,
  trackingErrorLogged: false,
  error: null
};

let landmarker = null;
let landmarkerPromise = null;
let hintSignature = '';

const media = {
  lastVideoWidth: 0,
  lastVideoHeight: 0
};

/* ---------- Утилиты ---------- */

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const toFinite = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};
const prefersReducedMotion = () =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const priceFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });

function formatPrice(value) {
  return priceFormatter.format(value);
}

function formatDistance(km) {
  if (!Number.isFinite(km)) return '';
  if (km < 1) return `${Math.max(0, Math.round(km * 1000))} м`;
  return `${km.toFixed(1).replace('.', ',')} км`;
}

function plural(count, one, few, many) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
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

function normalizeTune(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    scale: clamp(toFinite(source.scale, 1), TUNE_LIMITS.scale[0], TUNE_LIMITS.scale[1]),
    y: clamp(toFinite(source.y, 0), TUNE_LIMITS.y[0], TUNE_LIMITS.y[1]),
    z: clamp(toFinite(source.z, 0), TUNE_LIMITS.z[0], TUNE_LIMITS.z[1])
  };
}

/* ---------- Three.js ---------- */

const renderer = new THREE.WebGLRenderer({
  canvas: els.canvas,
  alpha: true,
  antialias: true,
  powerPreference: 'high-performance'
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(MEDIAPIPE_VFOV, 1, 1, 10000);

// Мягкие студийные отражения — без них чёрные оправы выглядят плоскими.
try {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const environment = new RoomEnvironment();
  scene.environment = pmrem.fromScene(environment, 0.04).texture;
  environment.dispose();
  pmrem.dispose();
} catch (err) {
  console.warn('[OCHI] Не удалось подготовить окружение для материалов:', err);
}

scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3a3c, 0.45));

const keyLight = new THREE.DirectionalLight(0xffffff, 2.0);
keyLight.position.set(1.5, 2, 6);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xffffff, 0.8);
fillLight.position.set(-4, -1, 4);
scene.add(fillLight);

const anchor = new THREE.Group();
anchor.visible = false;
const modelSlot = new THREE.Group();
anchor.add(modelSlot);
scene.add(anchor);

const pose = {
  pos: new THREE.Vector3(0, 0, -60),
  quat: new THREE.Quaternion(),
  scale: new THREE.Vector3(1, 1, 1),
  targetPos: new THREE.Vector3(),
  targetQuat: new THREE.Quaternion(),
  targetScale: new THREE.Vector3(1, 1, 1),
  initialized: false,
  lastFrame: 0
};

const tmpMatrix = new THREE.Matrix4();
const tmpEye = new THREE.Vector3();

const loader = new GLTFLoader();

/* ---------- Статус и подсказка в шапке ---------- */

function updateStatusUI() {
  let text = 'Готово';
  let tone = 'ready';

  if (cam.starting) {
    text = 'Запуск камеры…';
    tone = 'loading';
  } else if (cam.active) {
    if (state.modelLoading) {
      text = 'Загрузка 3D…';
      tone = 'loading';
    } else if (!cam.ready) {
      text = 'Подготовка…';
      tone = 'loading';
    } else if (state.modelError) {
      text = 'Модель недоступна';
      tone = 'error';
    } else if (cam.trackingError) {
      text = 'Сбой трекинга';
      tone = 'error';
    } else if (!cam.faceFound) {
      text = 'Ищу лицо…';
      tone = 'searching';
    } else {
      text = 'Лицо в кадре';
      tone = 'active';
    }
  } else if (cam.error) {
    text = cam.error.status;
    tone = 'error';
  } else if (state.modelLoading) {
    text = 'Загрузка 3D…';
    tone = 'loading';
  } else if (state.modelError) {
    text = 'Модель недоступна';
    tone = 'error';
  }

  if (els.statusText.textContent !== text) els.statusText.textContent = text;
  if (els.status.dataset.state !== tone) els.status.dataset.state = tone;
  if (els.status.title !== text) els.status.title = text;
}

function setHint(tone, title, text, loading) {
  const signature = `${tone}|${title}|${text}|${loading ? 1 : 0}`;
  if (signature === hintSignature) return;
  hintSignature = signature;
  els.hint.hidden = false;
  els.hint.dataset.tone = tone;
  els.hintTitle.textContent = title;
  els.hintText.textContent = text;
  els.hintSpinner.hidden = !loading;
}

function hideHint() {
  if (hintSignature === 'hidden') return;
  hintSignature = 'hidden';
  els.hint.hidden = true;
}

function updateHintUI() {
  if (cam.starting) {
    setHint('loading', 'Запуск камеры…', 'Разрешите доступ к камере в браузере', true);
    return;
  }
  if (cam.error) {
    setHint('error', cam.error.status, cam.error.text, false);
    return;
  }
  if (state.modelLoading) {
    setHint('loading', 'Загрузка 3D-модели…', 'Секунду, готовим оправу', true);
    return;
  }
  if (state.modelError) {
    setHint('error', 'Модель недоступна', 'Выберите другую оправу — остальные модели продолжат работать', false);
    return;
  }
  if (!cam.active) {
    setHint('idle', 'Камера выключена', 'Нажмите «Включить камеру» и наведите её на лицо', false);
    return;
  }
  if (!cam.ready) {
    setHint('loading', 'Готовим трекинг лица…', 'Загружаем MediaPipe Face Landmarker', true);
    return;
  }
  if (cam.trackingError) {
    setHint('error', 'Сбой трекинга', 'Попробуйте остановить и снова включить камеру', false);
    return;
  }
  if (!cam.faceFound) {
    setHint('idle', 'Ищем лицо…', 'Встаньте по центру кадра и смотрите в камеру', false);
    return;
  }
  hideHint();
}

function setFaceFound(found) {
  if (cam.faceFound === found) return;
  cam.faceFound = found;
  updateStatusUI();
  updateHintUI();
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
    if (!item || typeof item !== 'object' || typeof item.glb !== 'string' || !item.glb.trim()) continue;
    result[id] = {
      title: typeof item.title === 'string' && item.title.trim() ? item.title : id,
      subtitle: typeof item.subtitle === 'string' ? item.subtitle : '',
      glb: item.glb.trim(),
      tune: normalizeTune(item.tune),
      stores: Array.isArray(item.stores) ? item.stores.map(normalizeStore).filter(Boolean) : []
    };
  }
  return result;
}

async function loadCatalog() {
  let raw = null;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch(CATALOG_URL, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    raw = await response.json();
  } catch (err) {
    console.warn('[OCHI] Не удалось загрузить data/stores.json, использую резервный каталог:', err);
  } finally {
    window.clearTimeout(timer);
  }

  let catalog = normalizeCatalog(raw);
  if (Object.keys(catalog).length === 0) {
    catalog = normalizeCatalog(FALLBACK_CATALOG);
  }

  state.catalog = catalog;
  state.ids = Object.keys(catalog);
  state.activeId = state.ids[0] || null;
  state.tunes.clear();
  state.failed.clear();
}

/* ---------- Карточки моделей ---------- */

function syncActiveModelUI() {
  for (const [id, refs] of state.buttons) {
    const active = id === state.activeId;
    refs.btn.classList.toggle('is-active', active);
    refs.btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function setModelCardState(id, mode) {
  const refs = state.buttons.get(id);
  if (!refs) return;
  refs.btn.dataset.state = mode;
  refs.btn.setAttribute('aria-busy', mode === 'loading' ? 'true' : 'false');

  if (mode === 'loading') {
    refs.tag.hidden = false;
    refs.tag.dataset.tone = 'loading';
    refs.tag.textContent = 'загрузка…';
  } else if (mode === 'error') {
    refs.tag.hidden = false;
    refs.tag.dataset.tone = 'error';
    refs.tag.textContent = 'недоступна';
  } else {
    refs.tag.hidden = true;
    refs.tag.textContent = '';
    refs.tag.removeAttribute('data-tone');
  }
}

function renderModelButtons() {
  state.buttons.clear();
  els.models.replaceChildren();

  for (const id of state.ids) {
    const item = state.catalog[id];
    const prices = item.stores.map((store) => store.price).filter(Number.isFinite);
    const minPrice = prices.length ? Math.min(...prices) : null;

    const btn = createElement('button', 'model-btn');
    btn.type = 'button';
    btn.dataset.id = id;
    btn.dataset.state = 'ready';
    btn.setAttribute('aria-pressed', id === state.activeId ? 'true' : 'false');

    const check = createElement('span', 'model-check');
    check.setAttribute('aria-hidden', 'true');
    check.innerHTML =
      '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.2l2.5 2.5 5.1-5.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const foot = createElement('span', 'model-foot');
    if (minPrice !== null) foot.append(createElement('span', 'model-price', `от ${formatPrice(minPrice)} сом`));

    const tag = createElement('span', 'model-tag');
    tag.hidden = true;
    foot.append(tag);

    btn.append(
      check,
      createElement('span', 'model-name', item.title),
      createElement('span', 'model-sub', item.subtitle),
      foot
    );
    btn.addEventListener('click', () => {
      void selectModel(id);
    });

    els.models.append(btn);
    state.buttons.set(id, { btn, tag });
  }

  syncActiveModelUI();
}

/* ---------- Загрузка и подготовка .glb ---------- */

function resolveModelUrl(value) {
  const glb = String(value || '').trim();
  if (!glb) throw new Error('Не указан файл модели');

  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(glb)) {
    try {
      return new URL(glb, document.baseURI).href;
    } catch {
      throw new Error(`Некорректный адрес модели: ${glb}`);
    }
  }

  // «glasses-1.glb» — имя внутри ./assets/. Путь со слешем считаем путём от корня сайта.
  if (glb.startsWith('/') || glb.startsWith('./') || glb.startsWith('../') || glb.includes('/')) {
    return new URL(glb, document.baseURI).href;
  }
  return new URL(glb, ASSET_BASE).href;
}

async function restyleMaterial(gltf, material, isLens) {
  const specGloss =
    material.userData?.gltfExtensions?.KHR_materials_pbrSpecularGlossiness;

  if (specGloss) {
    // GLTFLoader в r170 уже не умеет KHR_materials_pbrSpecularGlossiness.
    // Переносим хотя бы diffuse/glossiness в обычный PBR-материал.
    const diffuse = Array.isArray(specGloss.diffuseFactor)
      ? specGloss.diffuseFactor
      : [1, 1, 1, 1];
    const alpha = toFinite(diffuse[3], 1);
    const gloss = clamp(toFinite(specGloss.glossinessFactor, 1), 0, 1);

    const converted = new THREE.MeshStandardMaterial({
      name: material.name || 'specGloss',
      color: new THREE.Color().setRGB(
        toFinite(diffuse[0], 1),
        toFinite(diffuse[1], 1),
        toFinite(diffuse[2], 1),
        THREE.LinearSRGBColorSpace
      ),
      roughness: isLens ? 0.08 : clamp(1 - gloss, 0.14, 0.85),
      metalness: 0,
      side: material.side,
      transparent: isLens || material.transparent,
      opacity: isLens ? Math.min(alpha, 0.32) : material.transparent ? alpha : 1,
      depthWrite: !(isLens || material.transparent),
      envMapIntensity: isLens ? 0.9 : 0.5
    });

    if (specGloss.diffuseTexture && Number.isInteger(specGloss.diffuseTexture.index)) {
      try {
        const texture = await gltf.parser.getDependency('texture', specGloss.diffuseTexture.index);
        if (texture) {
          texture.colorSpace = THREE.SRGBColorSpace;
          converted.map = texture;
          converted.needsUpdate = true;
        }
      } catch (err) {
        console.warn('[OCHI] Не удалось загрузить diffuse-текстуру specGloss-материала:', err);
      }
    }

    return converted;
  }

  if (isLens) {
    // Клон, чтобы не менять материал, который может использоваться и рамкой.
    const lens = material.clone();
    lens.transparent = true;
    lens.opacity = Math.min(lens.opacity ?? 1, 0.32);
    lens.depthWrite = false;
    lens.side = THREE.DoubleSide;
    if (lens.isMeshStandardMaterial) {
      lens.roughness = Math.min(lens.roughness ?? 0.5, 0.1);
      lens.metalness = Math.min(lens.metalness ?? 0, 0.1);
      lens.envMapIntensity = Math.min(lens.envMapIntensity ?? 1, 0.9);
    }
    lens.needsUpdate = true;
    return lens;
  }

  return material;
}

async function restyleMaterials(gltf) {
  const cache = new Map();
  const meshes = [];
  gltf.scene.traverse((object) => {
    if (object.isMesh) meshes.push(object);
  });

  for (const mesh of meshes) {
    // Оправу двигает матрица лица; не даём frustum culling спрятать её на долю секунды.
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;

    const materialList = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const lensByMesh =
      LENS_NAME_RE.test(mesh.name || '') ||
      LENS_NAME_RE.test(mesh.parent?.name || '');

    const styled = [];
    for (const material of materialList) {
      if (!material) {
        styled.push(material);
        continue;
      }
      const isLens = lensByMesh || LENS_NAME_RE.test(material.name || '');
      const cacheKey = `${material.uuid}:${isLens ? 'lens' : 'frame'}`;
      let result = cache.get(cacheKey);
      if (!result) {
        result = await restyleMaterial(gltf, material, isLens);
        cache.set(cacheKey, result);
      }
      styled.push(result);
    }

    mesh.material = Array.isArray(mesh.material) ? styled : styled[0];
  }
}

async function buildModel(id) {
  const item = state.catalog[id];
  if (!item) throw new Error('Модель отсутствует в каталоге');

  const url = resolveModelUrl(item.glb);
  const gltf = await loader.loadAsync(url);

  await restyleMaterials(gltf);

  const root = gltf.scene;
  root.traverse((object) => {
    if (object.isLight || object.isCamera) object.visible = false;
  });
  root.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) throw new Error('В модели нет геометрии');

  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  if (!Number.isFinite(size.x) || size.x <= 0) throw new Error('Некорректный размер модели');

  const normalize = new THREE.Group();
  normalize.name = `ochi:fit:${id}`;
  normalize.add(root);

  // Масштабируем по ширине (ширина bbox = 1), центрируем X/Y по Box3.
  // По Z ставим в ноль переднюю плоскость (max Z) — так переносица и линзы
  // оказываются там, где мы их ждём, а дужки уходят назад.
  const scale = 1 / size.x;
  normalize.scale.setScalar(scale);
  normalize.position.set(-center.x * scale, -center.y * scale, -box.max.z * scale);

  const placement = new THREE.Group();
  placement.name = `ochi:placement:${id}`;
  placement.add(normalize);
  return placement;
}

function getGlassesModel(id) {
  if (state.loaded.has(id)) return Promise.resolve(state.loaded.get(id));
  if (state.pending.has(id)) return state.pending.get(id);

  const promise = buildModel(id)
    .then((placement) => {
      state.loaded.set(id, placement);
      return placement;
    })
    .finally(() => {
      state.pending.delete(id);
    });

  state.pending.set(id, promise);
  return promise;
}

let faceOccluderPromise = null;

function ensureFaceOccluder() {
  if (faceOccluderPromise) return faceOccluderPromise;

  faceOccluderPromise = (async () => {
    try {
      const response = await fetch(FACE_OCCLUDER_URL);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const group = new OBJLoader().parse(await response.text());

      const material = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: true,
        depthTest: true,
        side: THREE.DoubleSide
      });

      group.traverse((object) => {
        if (!object.isMesh) return;
        object.material = material;
        object.renderOrder = -1;
        object.frustumCulled = false;
      });

      group.name = 'ochi:face-occluder';
      anchor.add(group);
      return group;
    } catch (err) {
      // Файл необязательный: без него примерка работает, просто дужки
      // не прячутся за головой при повороте.
      console.warn('[OCHI] Occluder лица не загружен — примерка работает без него:', err);
      return null;
    }
  })();

  return faceOccluderPromise;
}

/* ---------- Подгонка ---------- */

function getTune(id) {
  if (!state.tunes.has(id)) {
    state.tunes.set(id, normalizeTune(state.catalog[id]?.tune));
  }
  return state.tunes.get(id);
}

function applyTuneToPlacement() {
  if (!state.placement || !state.activeId) return;
  const tune = getTune(state.activeId);

  state.placement.scale.setScalar(FIT_WIDTH * FACE.width * tune.scale);
  state.placement.position.set(
    0,
    FACE.eyeY - EYE_DROP + tune.y,
    FACE.bridgeZ + LENS_GAP + tune.z
  );
}

function updateTuneUI() {
  const hasModel = Boolean(state.activeId && state.catalog[state.activeId]);
  const tune = hasModel ? getTune(state.activeId) : { scale: 1, y: 0, z: 0 };

  els.scaleRange.disabled = !hasModel;
  els.heightRange.disabled = !hasModel;
  els.resetTune.disabled = !hasModel;

  els.scaleRange.value = String(tune.scale);
  els.heightRange.value = String(tune.y);
  els.scaleOut.textContent = `${tune.scale.toFixed(2)}×`;
  els.heightOut.textContent = `${tune.y < 0 ? '−' : '+'}${Math.abs(tune.y).toFixed(2)} см`;
}

function onTuneInput() {
  if (!state.activeId) return;
  const current = getTune(state.activeId);
  const next = normalizeTune({
    scale: Number(els.scaleRange.value),
    y: Number(els.heightRange.value),
    z: current.z
  });

  state.tunes.set(state.activeId, next);
  updateTuneUI();
  applyTuneToPlacement();
}

function resetTune() {
  if (!state.activeId) return;
  state.tunes.set(state.activeId, normalizeTune(state.catalog[state.activeId]?.tune));
  updateTuneUI();
  applyTuneToPlacement();
}

/* ---------- Выбор модели ---------- */

async function selectModel(id) {
  const item = state.catalog[id];
  if (!item) return;

  // Повторный клик по уже выбранной и загруженной оправе ничего не ломает:
  // модель не мигает и не перезагружается.
  if (id === state.activeId && state.placement && state.loaded.has(id)) {
    renderStores();
    return;
  }

  const token = ++state.token;
  state.activeId = id;
  state.failed.delete(id);
  state.modelError = false;
  state.modelLoading = true;
  state.placement = null;

  modelSlot.clear();
  anchor.visible = false;

  for (const [otherId, refs] of state.buttons) {
    if (otherId !== id && refs.btn.dataset.state === 'loading') {
      setModelCardState(otherId, 'ready');
    }
  }
  setModelCardState(id, 'loading');
  syncActiveModelUI();
  updateTuneUI();
  renderStores();
  updateStatusUI();
  updateHintUI();

  try {
    const placement = await getGlassesModel(id);
    if (token !== state.token) return;

    state.placement = placement;
    applyTuneToPlacement();
    modelSlot.add(placement);
    state.modelLoading = false;
    setModelCardState(id, 'ready');
  } catch (err) {
    console.error('[OCHI] Не удалось загрузить модель', id, err);
    state.failed.add(id);
    setModelCardState(id, 'error');

    if (token === state.token) {
      state.modelLoading = false;
      state.modelError = true;
      state.placement = null;
      modelSlot.clear();
    }
  } finally {
    if (token === state.token) {
      updateStatusUI();
      updateHintUI();
    }
  }
}

/* ---------- Магазины ---------- */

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
    els.drawerMeta.textContent = 'Нет данных о моделях';
    els.storeList.replaceChildren(
      createElement('li', 'store-empty', 'Каталог магазинов пока недоступен.')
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

/* ---------- Шторка ---------- */

function updateDrawerTriggers() {
  const expanded = state.drawerOpen ? 'true' : 'false';
  els.shopsNavBtn.setAttribute('aria-expanded', expanded);
  els.heroShopsBtn.setAttribute('aria-expanded', expanded);
}

function openDrawer(trigger) {
  if (state.drawerOpen) return;

  state.drawerOpen = true;
  state.drawerTrigger = trigger || document.activeElement;

  renderStores();
  els.drawer.hidden = false;
  els.drawerBackdrop.hidden = false;
  document.body.classList.add('is-locked');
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
  document.body.classList.remove('is-locked');
  updateDrawerTriggers();

  const trigger = state.drawerTrigger;
  state.drawerTrigger = null;
  if (trigger && typeof trigger.focus === 'function' && trigger.isConnected) {
    trigger.focus({ preventScroll: true });
  }
}

function onDrawerKeydown(event) {
  if (event.key !== 'Tab') return;

  const focusable = Array.from(
    els.drawer.querySelectorAll(
      'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => node.offsetParent !== null);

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

/* ---------- Камера ---------- */

function updateCameraButtons() {
  els.camBtn.hidden = cam.active;
  els.camBtn.disabled = cam.starting;
  els.stopBtn.hidden = !cam.active;
  els.stopBtn.disabled = cam.starting;
  els.heroStartBtn.disabled = cam.starting || cam.active;
  els.heroStartBtn.textContent = cam.active ? 'Камера включена' : 'Включить камеру';
}

function cameraErrorInfo(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return {
        status: 'Нет доступа к камере',
        text: 'Разрешите доступ к камере в настройках браузера и попробуйте снова.'
      };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return {
        status: 'Камера не найдена',
        text: 'Подключите камеру или откройте сайт на устройстве с камерой.'
      };
    case 'NotReadableError':
    case 'TrackStartError':
      return {
        status: 'Камера занята',
        text: 'Камера уже используется другим приложением. Закройте его и попробуйте снова.'
      };
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return {
        status: 'Камера не подошла',
        text: 'Не удалось подобрать параметры камеры. Попробуйте ещё раз.'
      };
    default:
      return {
        status: 'Ошибка камеры',
        text: 'Не удалось запустить камеру. Проверьте разрешения и попробуйте ещё раз.'
      };
  }
}

async function openCameraStream() {
  const attempts = [
    {
      audio: false,
      video: {
        facingMode: { ideal: 'user' },
        // Задаём только ширину: если вместе с ней попросить ландшафтную
        // высоту, браузер на портретной камере обрежет кадр по бокам
        // (и может отрезать лицо). Без height соотношение сторон остаётся
        // родным для камеры, а resize() сам подгонит FOV под object-fit: cover.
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
    } catch (err) {
      lastError = err;
      if (
        err?.name === 'NotAllowedError' ||
        err?.name === 'SecurityError' ||
        err?.name === 'NotFoundError' ||
        err?.name === 'DevicesNotFoundError'
      ) {
        break;
      }
    }
  }
  throw lastError || new Error('Не удалось открыть камеру');
}

function stopCamera() {
  cam.runId++;
  const stream = cam.stream;
  cam.stream = null;
  cam.active = false;
  cam.starting = false;
  cam.ready = false;
  cam.faceFound = false;
  cam.missCount = 0;
  cam.lastVideoTime = -1;
  cam.lastSeenAt = 0;
  cam.trackingError = false;
  cam.trackingErrorLogged = false;

  if (cam.raf) {
    window.cancelAnimationFrame(cam.raf);
    cam.raf = 0;
  }

  pose.initialized = false;
  pose.lastFrame = 0;

  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
  }
  els.video.pause();
  els.video.srcObject = null;

  anchor.visible = false;
  renderer.clear();

  updateCameraButtons();
  updateStatusUI();
  updateHintUI();
}

async function initLandmarker() {
  if (landmarker) return landmarker;
  if (landmarkerPromise) return landmarkerPromise;

  landmarkerPromise = (async () => {
    // MediaPipe грузится только при первом запуске камеры.
    const mediapipe = await import(MEDIAPIPE_MODULE_URL);
    const vision = await mediapipe.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

    const options = (delegate) => ({
      baseOptions: {
        modelAssetPath: FACE_MODEL_URL,
        delegate
      },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: true
    });

    let instance;
    try {
      instance = await mediapipe.FaceLandmarker.createFromOptions(vision, options('GPU'));
    } catch (gpuError) {
      console.warn('[OCHI] GPU-делегат MediaPipe недоступен, переключаюсь на CPU:', gpuError);
      instance = await mediapipe.FaceLandmarker.createFromOptions(vision, options('CPU'));
    }

    landmarker = instance;
    return instance;
  })().finally(() => {
    landmarkerPromise = null;
  });

  return landmarkerPromise;
}

async function startCamera() {
  if (cam.active || cam.starting) return;

  if (!navigator.mediaDevices?.getUserMedia) {
    cam.error = {
      status: 'Камера недоступна',
      text: 'Для доступа к камере откройте сайт по HTTPS или через localhost.'
    };
    updateStatusUI();
    updateHintUI();
    return;
  }

  const runId = ++cam.runId;
  cam.starting = true;
  cam.error = null;
  cam.trackingError = false;
  cam.trackingErrorLogged = false;
  updateCameraButtons();
  updateStatusUI();
  updateHintUI();

  document.getElementById('tryon')?.scrollIntoView({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    block: 'center'
  });

  // Запускаем загрузку MediaPipe параллельно с запросом камеры, но НЕ ждём её
  // перед getUserMedia: на iOS Safari запрос камеры лучше делать сразу из жеста.
  const landmarkerTask = initLandmarker();
  landmarkerTask.catch(() => {});

  let stream;
  try {
    stream = await openCameraStream();
  } catch (err) {
    if (runId !== cam.runId) return;
    cam.starting = false;
    cam.error = cameraErrorInfo(err);
    console.error('[OCHI] Ошибка доступа к камере:', err);
    updateCameraButtons();
    updateStatusUI();
    updateHintUI();
    return;
  }

  if (runId !== cam.runId) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }

  cam.starting = false;
  cam.active = true;
  cam.ready = false;
  cam.faceFound = false;
  cam.missCount = 0;
  cam.lastVideoTime = -1;
  cam.lastSeenAt = 0;
  cam.trackingError = false;
  cam.trackingErrorLogged = false;
  cam.stream = stream;
  pose.initialized = false;
  pose.lastFrame = 0;

  stream.getVideoTracks().forEach((track) => {
    track.addEventListener('ended', () => {
      if (cam.stream !== stream) return;
      cam.error = {
        status: 'Камера остановлена',
        text: 'Камера была отключена. Включите её снова, чтобы продолжить примерку.'
      };
      stopCamera();
    });
  });

  els.video.muted = true;
  els.video.playsInline = true;
  els.video.srcObject = stream;

  updateCameraButtons();
  updateStatusUI();
  updateHintUI();

  try {
    await els.video.play();
  } catch (err) {
    if (runId !== cam.runId) return;
    console.error('[OCHI] Не удалось запустить воспроизведение видео:', err);
    cam.active = false;
    cam.stream = null;
    stream.getTracks().forEach((track) => track.stop());
    els.video.srcObject = null;
    cam.error = {
      status: 'Ошибка видео',
      text: 'Не удалось запустить предпросмотр камеры. Попробуйте ещё раз.'
    };
    updateCameraButtons();
    updateStatusUI();
    updateHintUI();
    return;
  }

  if (runId !== cam.runId) return;

  resize();

  try {
    landmarker = await landmarkerTask;
  } catch (err) {
    if (runId !== cam.runId) return;
    console.error('[OCHI] Не удалось инициализировать трекинг лица:', err);
    cam.error = {
      status: 'Трекинг недоступен',
      text: 'Не удалось загрузить модуль распознавания лица. Проверьте интернет-соединение и попробуйте снова.'
    };
    stopCamera();
    return;
  }

  if (runId !== cam.runId || !cam.active) return;

  cam.ready = true;
  cam.lastVideoTime = -1;
  cam.lastSeenAt = 0;
  cam.trackingError = false;
  cam.trackingErrorLogged = false;
  pose.initialized = false;
  pose.lastFrame = 0;

  updateCameraButtons();
  updateStatusUI();
  updateHintUI();

  if (!cam.raf) cam.raf = window.requestAnimationFrame(loop);
}

/* ---------- Трекинг и отрисовка ---------- */

function markFaceMissing() {
  cam.missCount += 1;
  if (cam.missCount >= FACE_MISSES_TO_LOSE) setFaceFound(false);
}

function applyEyeCorrection(position, quaternion, scale, landmarks) {
  if (!landmarks || landmarks.length < 363) return;

  let observedX = 0;
  let observedY = 0;
  let count = 0;

  for (const index of EYE_LANDMARK_IDS) {
    const landmark = landmarks[index];
    if (landmark && Number.isFinite(landmark.x) && Number.isFinite(landmark.y)) {
      observedX += landmark.x;
      observedY += landmark.y;
      count += 1;
    }
  }
  if (count < EYE_LANDMARK_IDS.length) return;

  observedX /= count;
  observedY /= count;

  tmpEye
    .set(0, FACE.eyeY, FACE.eyeZ)
    .multiply(scale)
    .applyQuaternion(quaternion)
    .add(position);

  const depth = -tmpEye.z;
  if (!Number.isFinite(depth) || depth < 5) return;

  const videoAspect = (els.video.videoWidth || 16) / (els.video.videoHeight || 9);
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(MEDIAPIPE_VFOV / 2));
  const projectedX = 0.5 + (tmpEye.x / depth) / (2 * tanHalf * videoAspect);
  const projectedY = 0.5 - (tmpEye.y / depth) / (2 * tanHalf);

  const dx = (observedX - projectedX) * (2 * tanHalf * videoAspect) * depth;
  const dy = -(observedY - projectedY) * (2 * tanHalf) * depth;

  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;

  // MediaPipe 0.10.x иногда даёт небольшое смещение canonical-модели
  // относительно реального меша, особенно когда лицо не в центре кадра.
  // Дотягиваем оправу по реальному центру глаз.
  position.x += clamp(dx, -EYE_CORRECTION_LIMIT, EYE_CORRECTION_LIMIT);
  position.y += clamp(dy, -EYE_CORRECTION_LIMIT, EYE_CORRECTION_LIMIT);
}

function snapPose() {
  pose.pos.copy(pose.targetPos);
  pose.quat.copy(pose.targetQuat);
  pose.scale.copy(pose.targetScale);
  pose.initialized = true;
}

function handleDetection(result) {
  const data = result?.facialTransformationMatrixes?.[0]?.data;
  if (!data || data.length !== 16) {
    markFaceMissing();
    return;
  }

  tmpMatrix.fromArray(data);
  tmpMatrix.decompose(pose.targetPos, pose.targetQuat, pose.targetScale);

  const { targetPos, targetScale } = pose;
  if (
    !Number.isFinite(targetPos.x) ||
    !Number.isFinite(targetPos.y) ||
    !Number.isFinite(targetPos.z) ||
    !Number.isFinite(targetScale.x) ||
    targetScale.x <= 0
  ) {
    markFaceMissing();
    return;
  }

  applyEyeCorrection(
    pose.targetPos,
    pose.targetQuat,
    pose.targetScale,
    result.faceLandmarks?.[0]
  );

  const now = performance.now();
  const previousSeen = cam.lastSeenAt;
  cam.lastSeenAt = now;
  cam.missCount = 0;

  const jumped = pose.targetPos.distanceToSquared(pose.pos) > 45 * 45;
  if (!pose.initialized || now - previousSeen > POSE_RESET_GAP_MS || jumped) {
    snapPose();
  }

  setFaceFound(true);
}

function updatePose(now) {
  if (!pose.initialized) {
    anchor.visible = false;
    return;
  }

  let dt = 0;
  if (pose.lastFrame) {
    dt = Math.min(Math.max((now - pose.lastFrame) / 1000, 0), 0.1);
  }
  pose.lastFrame = now;

  if (dt > 0) {
    pose.pos.lerp(pose.targetPos, 1 - Math.exp(-dt / SMOOTH_POS));
    pose.quat.slerp(pose.targetQuat, 1 - Math.exp(-dt / SMOOTH_ROT));
    pose.scale.lerp(pose.targetScale, 1 - Math.exp(-dt / SMOOTH_SCALE));
  }

  anchor.position.copy(pose.pos);
  anchor.quaternion.copy(pose.quat);
  anchor.scale.copy(pose.scale);

  const grace = now - cam.lastSeenAt < FACE_LOST_GRACE_MS;
  anchor.visible =
    cam.active &&
    cam.ready &&
    !cam.trackingError &&
    Boolean(state.placement) &&
    (cam.faceFound || grace);
}

function loop(now) {
  if (!cam.active) return;

  cam.raf = window.requestAnimationFrame(loop);

  const video = els.video;
  if (video.videoWidth !== media.lastVideoWidth || video.videoHeight !== media.lastVideoHeight) {
    media.lastVideoWidth = video.videoWidth;
    media.lastVideoHeight = video.videoHeight;
    if (video.videoWidth > 0) resize();
  }

  if (cam.ready && landmarker && video.readyState >= 2 && video.videoWidth > 0) {
    if (video.currentTime !== cam.lastVideoTime) {
      cam.lastVideoTime = video.currentTime;

      try {
        const result = landmarker.detectForVideo(video, performance.now());

        if (cam.trackingError) {
          cam.trackingError = false;
          cam.trackingErrorLogged = false;
          updateStatusUI();
          updateHintUI();
        }

        handleDetection(result);
      } catch (err) {
        if (!cam.trackingError) {
          cam.trackingError = true;
          cam.trackingErrorLogged = true;
          console.error('[OCHI] Ошибка трекинга лица:', err);
          cam.missCount = FACE_MISSES_TO_LOSE;
          setFaceFound(false);
          updateStatusUI();
          updateHintUI();
        }
      }
    }
  }

  updatePose(now);
  renderer.render(scene, camera);
}

/* ---------- Размеры и проекция ---------- */

function resize() {
  const rect = els.stage.getBoundingClientRect();
  const width = Math.max(1, rect.width);
  const height = Math.max(1, rect.height);

  const videoWidth = els.video.videoWidth || 16;
  const videoHeight = els.video.videoHeight || 9;
  const stageAspect = width / height;
  const videoAspect = videoWidth / videoHeight;
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(MEDIAPIPE_VFOV / 2));

  camera.aspect = stageAspect;

  // Видео растянуто object-fit: cover. Если оно выше сцены, cover обрезает
  // верх/низ — значит, вертикальный FOV нужно сузить, иначе очки «поедут»
  // относительно лица. Если видео шире сцены, обрезаются бока, а FOV тот же.
  camera.fov =
    videoAspect >= stageAspect
      ? MEDIAPIPE_VFOV
      : THREE.MathUtils.radToDeg(2 * Math.atan(tanHalf * (videoAspect / stageAspect)));
  camera.updateProjectionMatrix();

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height, false);
}

/* ---------- События ---------- */

function bindEvents() {
  els.camBtn.addEventListener('click', startCamera);
  els.heroStartBtn.addEventListener('click', startCamera);
  els.stopBtn.addEventListener('click', stopCamera);

  els.shopsNavBtn.addEventListener('click', (event) => openDrawer(event.currentTarget));
  els.heroShopsBtn.addEventListener('click', (event) => openDrawer(event.currentTarget));
  els.closeDrawer.addEventListener('click', closeDrawer);
  els.drawerBackdrop.addEventListener('click', closeDrawer);
  els.drawer.addEventListener('keydown', onDrawerKeydown);
  els.sortSelect.addEventListener('change', renderStores);
  els.geoBtn.addEventListener('click', requestGeolocation);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.drawerOpen) {
      event.preventDefault();
      closeDrawer();
    }
  });

  els.scaleRange.addEventListener('input', onTuneInput);
  els.heightRange.addEventListener('input', onTuneInput);
  els.resetTune.addEventListener('click', resetTune);

  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', resize);
  els.video.addEventListener('loadedmetadata', resize);
  els.video.addEventListener('loadeddata', resize);

  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(() => resize());
    observer.observe(els.stage);
  }

  window.addEventListener('pagehide', () => {
    if (cam.active) stopCamera();
  });
}

/* ---------- Старт ---------- */

async function init() {
  void ensureFaceOccluder();
  await loadCatalog();
  renderModelButtons();
  updateTuneUI();
  renderStores();
  updateStatusUI();
  updateHintUI();
  resize();

  if (!state.activeId) {
    state.modelLoading = false;
    state.modelError = true;
    updateStatusUI();
    updateHintUI();
    return;
  }

  await selectModel(state.activeId);
}

bindEvents();
updateCameraButtons();
updateTuneUI();
resize();
updateStatusUI();
updateHintUI();

init().catch((err) => {
  console.error('[OCHI] Ошибка инициализации:', err);
  state.modelLoading = false;
  state.modelError = true;
  updateStatusUI();
  updateHintUI();
});
