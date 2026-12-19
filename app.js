import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js';
import { GLTFLoader } from 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/loaders/GLTFLoader.js';
import { FaceLandmarker, FilesetResolver } from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/+esm';

const els = {
  video: document.getElementById('camera'),
  canvas: document.getElementById('gl'),
  status: document.getElementById('status'),
  hint: document.getElementById('hint'),
  models: document.getElementById('models'),
  camBtn: document.getElementById('camBtn'),
  stopBtn: document.getElementById('stopBtn'),
  shopsBtn: document.getElementById('shopsBtn'),
  scaleRange: document.getElementById('scaleRange'),
  drawer: document.getElementById('drawer'),
  drawerTitle: document.getElementById('drawerTitle'),
  closeDrawer: document.getElementById('closeDrawer'),
  geoBtn: document.getElementById('geoBtn'),
  sortSelect: document.getElementById('sortSelect'),
  storeList: document.getElementById('storeList')
};

const catalog = await (await fetch('./data/stores.json')).json();
const modelIds = Object.keys(catalog);
let activeId = modelIds[0];
let stream = null;
let landmarker = null;
let userCoords = null;
let rafId = 0;
let lastTime = -1;

const renderer = new THREE.WebGLRenderer({ canvas: els.canvas, alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 50);
scene.add(new THREE.AmbientLight(0xffffff, 1.3));
const dirLight = new THREE.DirectionalLight(0xfff3dc, 2.2);
dirLight.position.set(2, 4, 5);
scene.add(dirLight);

const anchor = new THREE.Group();
anchor.visible = false;
scene.add(anchor);

const loader = new GLTFLoader();
const loadedModels = new Map();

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
  root.scale.setScalar(norm * (item.tune?.scale ?? 1));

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
  loadedModels.set(id, wrapper);
  return wrapper;
}

async function selectModel(id) {
  activeId = id;
  els.scaleRange.value = catalog[id].tune?.scale ?? 1;
  [...els.models.children].forEach((btn) => btn.classList.toggle('is-active', btn.dataset.id === id));
  anchor.clear();
  const model = await getGlassesModel(id);
  anchor.add(model);
  renderStores();
}

function renderModelButtons() {
  els.models.innerHTML = modelIds.map((id) => `
    <button class="model-btn ${id === activeId ? 'is-active' : ''}" data-id="${id}" type="button">
      <strong>${catalog[id].title}</strong>
      <small>${catalog[id].subtitle}</small>
    </button>
  `).join('');
  els.models.onclick = (e) => {
    const btn = e.target.closest('.model-btn');
    if (btn) selectModel(btn.dataset.id);
  };
}

function distanceKm(a, b) {
  const R = 6371;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function renderStores() {
  const item = catalog[activeId];
  els.drawerTitle.textContent = `Где купить: ${item.title}`;
  const mode = els.sortSelect.value;

  const rows = item.stores.map((s) => {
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
          <div style="font-size:12px;color:var(--muted)">${s.address}${s.dist !== null ? ` · ${s.dist.toFixed(1)} км` : ''}</div>
        </div>
        <a href="${mapsUrl}" target="_blank" rel="noopener">Маршрут</a>
      </li>
    `;
  }).join('');
}

async function initLandmarker() {
  if (landmarker) return landmarker;
  const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm');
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
  const w = els.canvas.clientWidth || innerWidth;
  const h = els.canvas.clientHeight || innerHeight;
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
      // Зеркалим по X под фронтальную камеру
      const mirror = new THREE.Matrix4().makeScale(-1, 1, 1);
      m.premultiply(mirror);
      anchor.matrixAutoUpdate = false;
      anchor.matrix.copy(m);
      anchor.visible = true;
      els.hint.hidden = true;
      els.status.textContent = 'Лицо в кадре';
    } else {
      anchor.visible = false;
      els.hint.hidden = false;
      els.status.textContent = 'Ищу лицо';
    }
  }
  renderer.render(scene, camera);
  rafId = requestAnimationFrame(loop);
}

async function startCamera() {
  els.status.textContent = 'Запуск…';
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
}

function stopCamera() {
  cancelAnimationFrame(rafId);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  anchor.visible = false;
  els.camBtn.hidden = false;
  els.stopBtn.hidden = true;
  els.hint.hidden = false;
  els.status.textContent = 'Остановлено';
}

els.camBtn.onclick = () => startCamera().catch((err) => {
  console.error(err);
  els.status.textContent = 'Ошибка камеры';
});
els.stopBtn.onclick = stopCamera;
els.scaleRange.oninput = () => {
  const model = anchor.children[0];
  if (model) model.scale.setScalar(Number(els.scaleRange.value));
};
els.shopsBtn.onclick = () => { renderStores(); els.drawer.hidden = false; };
els.closeDrawer.onclick = () => { els.drawer.hidden = true; };
els.sortSelect.onchange = renderStores;
els.geoBtn.onclick = () => {
  navigator.geolocation?.getCurrentPosition(
    (pos) => { userCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude }; renderStores(); },
    () => { els.status.textContent = 'Геопозиция отклонена'; }
  );
};

window.addEventListener('resize', resize);
renderModelButtons();
await selectModel(activeId);
resize();