import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const video = document.getElementById('video');
const overlay = document.getElementById('overlay');
const startBtn = document.getElementById('startCam');
const hint = document.getElementById('hint');
const modelBtns = document.querySelectorAll('.model-btn');
const storesList = document.getElementById('storesList');

let currentModelUrl = 'assets/glasses-1.glb';
let renderer, scene, camera, glassesGroup;

// --- Three.js init ---
function initThree() {
  renderer = new THREE.WebGLRenderer({ canvas: overlay, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(overlay.clientWidth, overlay.clientHeight, false);

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(50, overlay.clientWidth / overlay.clientHeight, 0.1, 1000);
  camera.position.set(0, 0, 4);

  const light1 = new THREE.DirectionalLight(0xffffff, 1.2);
  light1.position.set(1, 2, 3);
  scene.add(light1);
  scene.add(new THREE.AmbientLight(0xffffff, 0.8));

  loadModel(currentModelUrl);
  animate();
}

function loadModel(url) {
  if (glassesGroup) scene.remove(glassesGroup);
  const loader = new GLTFLoader();
  loader.load(url, (gltf) => {
    glassesGroup = gltf.scene;
    // Масштаб/позиция под лицо (подстройте под модель)
    glassesGroup.scale.set(1, 1, 1);
    glassesGroup.position.set(0, 0.1, 0);
    glassesGroup.rotation.set(0, 0, 0);
    scene.add(glassesGroup);
    hint.textContent = `Модель загружена: ${url.split('/').pop()}`;
  }, undefined, (err) => {
    console.error(err);
    hint.textContent = 'Не удалось загрузить 3D-модель.';
  });
}

function animate() {
  requestAnimationFrame(animate);
  if (renderer && scene && camera) renderer.render(scene, camera);
}

function resizeRenderer() {
  if (!renderer) return;
  const w = overlay.clientWidth, h = overlay.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resizeRenderer);

// --- Camera ---
async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
    video.srcObject = stream;
    await video.play();
    hint.textContent = 'Камера включена. Примерка активна.';
    initThree();
  } catch (e) {
    console.error(e);
    hint.textContent = 'Нет доступа к камере. Разрешите доступ в браузере.';
  }
}
startBtn.addEventListener('click', startCamera);

// --- Model switch ---
modelBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    modelBtns.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentModelUrl = btn.dataset.model;
    if (scene) loadModel(currentModelUrl);
  });
});

// --- "AI" store search (reads stores.json and matches model name) ---
async function loadStores() {
  try {
    const res = await fetch('data/stores.json');
    const stores = await res.json();
    // Простейший "AI"-матчинг: если у магазина есть model или tags
    const current = currentModelUrl.split('/').pop().replace('.glb', '');
    const matched = stores.filter(s =>
      !s.model || s.model.toLowerCase().includes(current.toLowerCase()) ||
      (s.tags && s.tags.some(t => current.toLowerCase().includes(t.toLowerCase())))
    );
    renderStores(matched.length ? matched : stores);
  } catch (e) {
    console.error(e);
    storesList.innerHTML = '<p class="hint">Не удалось загрузить список магазинов.</p>';
  }
}

function renderStores(stores) {
  storesList.innerHTML = stores.map(s => `
    <div class="store-card">
      <h3>${s.name || 'Магазин'}</h3>
      <p>${s.address || ''}</p>
      <p>${s.price ? 'Цена: ' + s.price : ''}</p>
      ${s.url ? `<a class="btn btn-secondary" style="margin-top:12px" href="${s.url}" target="_blank">Перейти</a>` : ''}
    </div>
  `).join('');
}

loadStores();