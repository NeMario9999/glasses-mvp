import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FilesetResolver, FaceLandmarker } from '@mediapipe/tasks-vision';

const video = document.getElementById('video');
const overlay = document.getElementById('overlay');
const startBtn = document.getElementById('startCam');
const hint = document.getElementById('hint');
const modelBtns = document.querySelectorAll('.model-btn');
const storesList = document.getElementById('storesList');

let renderer, scene, camera, glassesGroup;
let faceLandmarker = null;
let currentModelUrl = 'assets/glasses-1.glb';
let isRunning = false;

// ---------- THREE.JS ----------
function initThree() {
  renderer = new THREE.WebGLRenderer({
    canvas: overlay,
    alpha: true,
    antialias: true
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(overlay.clientWidth, overlay.clientHeight, false);

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(
    50,
    overlay.clientWidth / overlay.clientHeight,
    0.1,
    1000
  );
  camera.position.set(0, 0, 4);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.4);
  keyLight.position.set(1, 2, 3);
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0xffffff, 0.6);
  fillLight.position.set(-1, 0, 2);
  scene.add(fillLight);

  scene.add(new THREE.AmbientLight(0xffffff, 0.9));

  loadModel(currentModelUrl);
  animate();
}

function loadModel(url) {
  if (glassesGroup) {
    scene.remove(glassesGroup);
    glassesGroup = null;
  }

  const loader = new GLTFLoader();
  loader.load(
    url,
    (gltf) => {
      glassesGroup = gltf.scene;

      // Прозрачные линзы (если в модели есть материалы с именем "lens")
      glassesGroup.traverse((child) => {
        if (child.isMesh) {
          const name = (child.name || '').toLowerCase();
          const matName = (child.material?.name || '').toLowerCase();
          if (name.includes('lens') || matName.includes('lens')) {
            child.material.transparent = true;
            child.material.opacity = 0.18;
            child.material.depthWrite = false;
          }
        }
      });

      // Начальный масштаб/позиция — подстроим при первом трекинге
      glassesGroup.scale.setScalar(0.001);
      glassesGroup.position.set(0, 0, 0);
      scene.add(glassesGroup);

      if (hint) hint.textContent = `Модель загружена: ${url.split('/').pop()}`;
    },
    undefined,
    (err) => {
      console.error('GLTF load error:', err);
      if (hint) hint.textContent = 'Не удалось загрузить 3D-модель.';
    }
  );
}

function animate() {
  requestAnimationFrame(animate);

  if (isRunning && video.readyState >= 2 && faceLandmarker) {
    const now = performance.now();
    const results = faceLandmarker.detectForVideo(video, now);

    if (results.faceLandmarks && results.faceLandmarks.length > 0) {
      updateGlassesPose(results.faceLandmarks[0]);
    }
  }

  if (renderer && scene && camera) {
    renderer.render(scene, camera);
  }
}

// ---------- FACE LANDMARKER ----------
async function initFaceLandmarker() {
  const vision = await FilesetResolver.forVisionTasks(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
  );

  faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: 'assets/face_landmarker.task',
      delegate: 'GPU'
    },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: true
  });
}

// ---------- ПОЗИЦИОНИРОВАНИЕ ОЧКОВ ----------
const _eyeL = new THREE.Vector3();
const _eyeR = new THREE.Vector3();
const _nose = new THREE.Vector3();
const _up = new THREE.Vector3();
const _right = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _basis = new THREE.Matrix4();
const _quat = new THREE.Quaternion();

function lmToVec(lm, target) {
  // MediaPipe: x,y в 0..1; переводим в NDC (-1..1), инвертируем Y
  target.set(lm.x * 2 - 1, -(lm.y * 2 - 1), 0);
  return target;
}

function updateGlassesPose(landmarks) {
  if (!glassesGroup) return;

  // Ключевые точки лица
  // 33 — внешний угол правого глаза (для пользователя левый)
  // 263 — внешний угол левого глаза
  // 168 — переносица (между бровями)
  // 6 — кончик носа (для направления вперёд)
  const L = landmarks[33];
  const R = landmarks[263];
  const N = landmarks[168];

  lmToVec(L, _eyeL);
  lmToVec(R, _eyeR);
  lmToVec(N, _nose);

  // Межзрачковое расстояние в NDC
  const iod = _eyeL.distanceTo(_eyeR);
  if (iod < 0.0001) return;

  // Масштаб: подбирается эмпирически под вашу GLB-модель.
  // Если очки слишком маленькие/большие — меняйте коэффициент.
  const SCALE_FACTOR = 1.15;
  const scale = iod * SCALE_FACTOR;

  // Центр между глазами
  const center = new THREE.Vector3().addVectors(_eyeL, _eyeR).multiplyScalar(0.5);

  // Смещение вниз к переносице (очки сидят чуть ниже линии глаз)
  const noseOffset = _nose.clone().sub(center).multiplyScalar(0.35);
  const position = center.clone().add(noseOffset);

  // Глубина: выносим очки немного вперёд от лица
  position.z = -0.05;

  // Ориентация: строим базис из направлений
  _right.copy(_eyeR).sub(_eyeL).normalize();       // ось X очков
  _up.set(0, 1, 0);
  _forward.crossVectors(_right, _up).normalize();  // ось Z
  _up.crossVectors(_forward, _right).normalize();  // ось Y

  _basis.makeBasis(_right, _up, _forward);
  _quat.setFromRotationMatrix(_basis);

  // Применяем к группе очков
  glassesGroup.position.copy(position);
  glassesGroup.quaternion.copy(_quat);
  glassesGroup.scale.setScalar(scale);

  // Поворот на 180° по Y, если модель смотрит не в ту сторону
  // glassesGroup.rotateY(Math.PI);
}

// ---------- КАМЕРА ----------
async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();

    if (!faceLandmarker) {
      if (hint) hint.textContent = 'Загружаем модель лица…';
      await initFaceLandmarker();
    }

    if (!renderer) initThree();

    isRunning = true;
    if (hint) hint.textContent = 'Камера включена. Наведите лицо в кадр.';
  } catch (e) {
    console.error(e);
    if (hint) hint.textContent = 'Нет доступа к камере. Разрешите доступ в браузере.';
  }
}

startBtn?.addEventListener('click', startCamera);

// ---------- ПЕРЕКЛЮЧЕНИЕ МОДЕЛЕЙ ----------
modelBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    modelBtns.forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentModelUrl = btn.dataset.model;
    if (scene) loadModel(currentModelUrl);
  });
});

// ---------- РАЗМЕР ----------
function resizeRenderer() {
  if (!renderer) return;
  const w = overlay.clientWidth;
  const h = overlay.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resizeRenderer);

// ---------- МАГАЗИНЫ ----------
async function loadStores() {
  try {
    const res = await fetch('data/stores.json');
    const stores = await res.json();

    const current = currentModelUrl.split('/').pop().replace('.glb', '');
    const matched = stores.filter((s) => {
      if (!s.models && !s.model) return true;
      const models = s.models || [s.model];
      return models.some((m) => String(m).toLowerCase().includes(current.toLowerCase()));
    });

    renderStores(matched.length ? matched : stores);
  } catch (e) {
    console.error(e);
    if (storesList) {
      storesList.innerHTML = '<p class="hint">Не удалось загрузить список магазинов.</p>';
    }
  }
}

function renderStores(stores) {
  if (!storesList) return;
  storesList.innerHTML = stores
    .map(
      (s) => `
      <div class="store-card">
        <h3>${s.name || 'Магазин'}</h3>
        <p>${s.address || ''}</p>
        ${s.price ? `<p>Цена: ${s.price}</p>` : ''}
        ${s.phone ? `<p>Тел: ${s.phone}</p>` : ''}
        ${s.url ? `<a class="btn btn-secondary" style="margin-top:12px" href="${s.url}" target="_blank">Перейти</a>` : ''}
      </div>`
    )
    .join('');
}

loadStores();