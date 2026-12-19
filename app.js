import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FaceLandmarker, FilesetResolver } from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/+esm';

const els = {
  video: document.getElementById('camera'),
  canvas: document.getElementById('gl'),
  status: document.getElementById('status'),
  hint: document.getElementById('hint'),
  models: document.getElementById('models'),
  camBtn: document.getElementById('camBtn'),
  heroStartBtn: document.getElementById('heroStartBtn'),
  stopBtn: document.getElementById('stopBtn'),
  shopsNavBtn: document.getElementById('shopsNavBtn'),
  heroShopsBtn: document.getElementById('heroShopsBtn'),
  scaleRange: document.getElementById('scaleRange'),
  drawer: document.getElementById('drawer'),
  drawerBackdrop: document.getElementById('drawerBackdrop'),
  drawerTitle: document.getElementById('drawerTitle'),
  closeDrawer: document.getElementById('closeDrawer'),
  geoBtn: document.getElementById('geoBtn'),
  sortSelect: document.getElementById('sortSelect'),
  storeList: document.getElementById('storeList')
};

const FALLBACK_CATALOG = {
  'glasses-1': {
    title: 'Оправа №1',
    subtitle: 'Лёгкий металл · UV400',
    glb: './assets/glasses-1.glb',
    tune: { scale: 1, y: 0, z: 0 },
    stores: [
      { name: 'Оптика Центр', address: 'пр. Чуй, 120', price: 3200, lat: 42.8759, lng: 74.6036 },
      { name: 'Vistavka Eyewear', address: 'ул. Киевская, 95', price: 2750, lat: 42.8732, lng: 74.5941 }
    ]
  },
  'glasses-2': {
    title: 'Оправа №2',
    subtitle: 'Ацетат · поляризация',
    glb: './assets/glasses-2.glb',
    tune: { scale: 1, y: 0, z: 0 },
    stores: [
      { name: 'Оптика Центр', address: 'пр. Чуй, 120', price: 4100, lat: 42.8759, lng: 74.6036 },
      { name: 'Sun & Frame', address: 'ул. Токтогула, 140', price: 3500, lat: 42.8708, lng: 74.5912 }
    ]
  }
};

let catalog = FALLBACK_CATALOG;
let modelIds = Object.keys(catalog);
let activeId = modelIds[0];
let stream = null;
let landmarker = null;
let userCoords = null;
let rafId = 0;
let lastTime = -1;

const renderer = new THREE.WebGLRenderer({ canvas: els.canvas, alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 50);

scene.add(new THREE.AmbientLight(0xffffff, 1.4));
const dirLight = new THREE.DirectionalLight(0xffffff, 2.0);
dirLight.position.set(2, 4, 5);
scene.add(dirLight);

const anchor = new THREE.Group();
anchor.visible = false;
scene.add(anchor);

const loader = new GLTFLoader();
const loadedModels = new Map();

function setStatus(text) {
  els.status.textContent = text;
}

async function loadCatalog() {
  try {
    const res = await fetch('./data/stores.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && Object.keys(data).length > 0) {
      catalog = data;
      modelIds = Object.keys(catalog);
      activeId = modelIds[0];
    }
  } catch (err) {
    console.warn('[OCHI] Не удалось загрузить data/stores.json, использую резервный каталог:', err);
  }
}

async function getGlassesModel(id) {
  if (loadedModels.has(id)) return loadedModels.get(id);
  const item = catalog[id];
  const gltf = await loader.loadAsync(item.glb);
  const root = gltf.scene;

  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  root.position.sub(center);

  const norm = size.x > 0 ? 0.16 / size.x : 1;
  root.scale.setScalar(norm);

  root.traverse((obj) => {
    if (obj.isMesh && obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => {
        if (/glass|lens/i.test(obj.name || m.name || '')) {
          m.transparent = true;
          m.opacity = Math.min(m.opacity ?? 0.35, 0.35);
          m.depthWrite = false;
        }
      });
    }
  });

  const wrapper = new THREE.Group();
  wrapper.add(root);
  wrapper.position.set(0, item.tune?.y ?? 0, item.tune?.z ?? 0);
  wrapper.scale.setScalar(item.tune?.scale ?? 1);
  loadedModels.set(id, wrapper);
  return wrapper;
}

async function selectModel(id) {
  if (!catalog[id]) return;
  activeId = id;
  els.scaleRange.value = catalog[id].tune?.scale ?? 1;
  [...els.models.children].forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.id === id);
  });

  renderStores();

  try {
    setStatus('Загрузка 3D…');
    anchor.clear();
    const model = await getGlassesModel(id);
    anchor.add(model);
    setStatus(stream ? 'Камера активна' : 'Готово');
  } catch (err) {
    console.error('[OCHI] Ошибка загрузки .glb:', catalog[id].glb, err);
    setStatus('Не найден .glb');
  }
}

function renderModelButtons() {
  els.models.innerHTML = modelIds.map((id) => {
    const item = catalog[id];
    const minPrice = item.stores?.length
      ? Math.min(...item.stores.map((s) => s.price))
      : null;
    return `
      <button class="model-btn ${id === activeId ? 'is-active' : ''}" data-id="${id}" type="button">
        <strong>${item.title}</strong>
        <small>${item.subtitle || ''}</small>
        ${minPrice !== null ? `<span class="model-price">от ${minPrice} сом</span>` : ''}
      </button>
    `;
  }).join('');

  els.models.onclick = (e) => {
    const btn = e.target.closest('.model-btn');
    if (btn) selectModel(btn.dataset.id);
  };
}

function distanceKm(a, b) {
  const R = 6371;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function renderStores() {
  const item = catalog[activeId];
  if (!item) return;

  els.drawerTitle.textContent = `Где купить: ${item.title}`;
  const mode = els.sortSelect.value;

  const rows = (item.stores || []).map((s) => {
    const dist = userCoords ? distanceKm(userCoords, s) : null;
    const score = dist === null ? s.price : s.price + dist * 250;
    return { ...s, dist, score };
  });

  rows.sort((a, b) => {
    if (mode === 'price') return a.price - b.price;
    if (mode === 'distance') return (a.dist ?? 9999) - (b.dist ?? 9999);
    return a.score - b.score;
  });

  els.storeList.innerHTML = rows.map((s) => {
    const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}`;
    return `
      <li class="store-item">
        <div>
          <strong>${s.name}</strong> · <span>${s.price} сом</span>
          <div class="store-sub">${s.address}${s.dist !== null ? ` · ${s.dist.toFixed(1)} км` : ''}</div>
        </div>
        <a href="${mapsUrl}" target="_blank" rel="noopener">Маршрут →</a>
      </li>
    `;
  }).join('');
}

function openDrawer() {
  renderStores();
  els.drawer.hidden = false;
  els.drawerBackdrop.hidden = false;
}

function closeDrawer() {
  els.drawer.hidden = true;
  els.drawerBackdrop.hidden = true;
}

async function initLandmarker() {
  if (landmarker) return landmarker;
  const vision = await FilesetResolver.forVisionTasks(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm'
  );
  landmarker = await FaceLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetPath: './assets/face_landmarker.task', delegate: 'GPU' },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: true
  });
  return landmarker;
}

function resize() {
  const w = els.canvas.clientWidth || 1;
  const h = els.canvas.clientHeight || 1;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

function loop() {
  if (!stream) return;

  if (els.video.readyState >= 2 && els.video.currentTime !== lastTime) {
    lastTime = els.video.currentTime;
    const res = landmarker.detectForVideo(els.video, performance.now());
    const matrix = res.facialTransformationMatrixes?.[0]?.data;

    if (matrix) {
      const m = new THREE.Matrix4().fromArray(matrix);
      const mirror = new THREE.Matrix4().makeScale(-1, 1, 1);
      m.premultiply(mirror);
      anchor.matrixAutoUpdate = false;
      anchor.matrix.copy(m);
      anchor.visible = true;
      els.hint.hidden = true;
      setStatus('Лицо в кадре');
    } else {
      anchor.visible = false;
      els.hint.hidden = false;
      setStatus('Ищу лицо');
    }
  }

  renderer.render(scene, camera);
  rafId = requestAnimationFrame(loop);
}

async function startCamera() {
  try {
    setStatus('Запуск камеры…');
    document.getElementById('tryon').scrollIntoView({ behavior: 'smooth', block: 'center' });
    await initLandmarker();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }
    });
    els.video.srcObject = stream;
    await els.video.play();
    els.camBtn.hidden = true;
    els.stopBtn.hidden = false;
    resize();
    loop();
  } catch (err) {
    console.error('[OCHI] Ошибка запуска камеры:', err);
    setStatus('Ошибка камеры');
  }
}

function stopCamera() {
  cancelAnimationFrame(rafId);
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  anchor.visible = false;
  els.camBtn.hidden = false;
  els.stopBtn.hidden = true;
  els.hint.hidden = false;
  setStatus('Остановлено');
}

// События
els.camBtn.onclick = startCamera;
els.heroStartBtn.onclick = startCamera;
els.stopBtn.onclick = stopCamera;
els.shopsNavBtn.onclick = openDrawer;
els.heroShopsBtn.onclick = openDrawer;
els.closeDrawer.onclick = closeDrawer;
els.drawerBackdrop.onclick = closeDrawer;
els.sortSelect.onchange = renderStores;

els.scaleRange.oninput = () => {
  const model = anchor.children[0];
  if (model) model.scale.setScalar(Number(els.scaleRange.value));
};

els.geoBtn.onclick = () => {
  if (!navigator.geolocation) {
    setStatus('Геопозиция недоступна');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      userCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      renderStores();
    },
    () => setStatus('Геопозиция отклонена')
  );
};

window.addEventListener('resize', resize);

// Безопасный запуск приложения
async function init() {
  await loadCatalog();
  renderModelButtons();
  await selectModel(activeId);
  resize();
}

init();