import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FilesetResolver, FaceLandmarker } from '@mediapipe/tasks-vision';

/* =========================================================
   DOM
   ========================================================= */
const video = document.getElementById('video');
const overlay = document.getElementById('overlay');
const startBtn = document.getElementById('startCam');
const hint = document.getElementById('hint');
const modelBtns = document.querySelectorAll('.model-btn');
const storesList = document.getElementById('storesList');

const setHint = (t) => { if (hint) hint.textContent = t; };

/* =========================================================
   STATE
   ========================================================= */
let renderer = null;
let scene = null;
let camera = null;
let glassesGroup = null;
let faceLandmarker = null;
let currentModelUrl = 'assets/glasses-1.glb';
let isRunning = false;
let lastVideoTime = -1;

/* =========================================================
   THREE.JS INIT
   ========================================================= */
function initThree() {
  if (!overlay) { console.error('Canvas #overlay не найден'); return; }
  if (renderer) return;

  renderer = new THREE.WebGLRenderer({
    canvas: overlay,
    alpha: true,
    antialias: true,
    powerPreference: 'high-performance'
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(overlay.clientWidth || 640, overlay.clientHeight || 480, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  scene = new THREE.Scene();

  camera = new THREE.PerspectiveCamera(
    50,
    (overlay.clientWidth || 640) / (overlay.clientHeight || 480),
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

/* =========================================================
   MODEL LOADING
   ========================================================= */
function loadModel(url) {
  if (!scene) return;

  if (glassesGroup) {
    scene.remove(glassesGroup);
    glassesGroup.traverse((o) => {
      if (o.isMesh) {
        o.geometry?.dispose?.();
        if (Array.isArray(o.material)) o.material.forEach((m) => m?.dispose?.());
        else o.material?.dispose?.();
      }
    });
    glassesGroup = null;
  }

  const loader = new GLTFLoader();
  loader.load(
    url,
    (gltf) => {
      glassesGroup = gltf.scene;

      // Прозрачные линзы
      glassesGroup.traverse((child) => {
        if (child.isMesh) {
          const n = (child.name || '').toLowerCase();
          const mn = (child.material?.name || '').toLowerCase();
          if (n.includes('lens') || mn.includes('lens')) {
            child.material.transparent = true;
            child.material.opacity = 0.18;
            child.material.depthWrite = false;
          }
        }
      });

      // Нормализуем модель: центр в (0,0,0), размер ~1
      const box = new THREE.Box3().setFromObject(glassesGroup);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z) || 1;

      glassesGroup.position.sub(center);           // центрируем
      glassesGroup.scale.setScalar(1 / maxDim);    // нормализуем размер

      // Оборачиваем в контейнер, чтобы offset не ломал нормализацию
      const wrapper = new THREE.Group();
      wrapper.add(glassesGroup);
      glassesGroup = wrapper;

      // Контейнер будет управляться матрицей лица
      glassesGroup.matrixAutoUpdate = false;

      scene.add(glassesGroup);
      setHint(`Модель загружена: ${url.split('/').pop()}`);
    },
    undefined,
    (err) => {
      console.error('GLTF load error:', err);
      setHint('Не удалось загрузить 3D-модель.');
    }
  );
}

/* =========================================================
   FACE LANDMARKER
   ========================================================= */
async function initFaceLandmarker() {
  if (faceLandmarker) return;

  const vision = await FilesetResolver.forVisionTasks(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
  );

  const isMobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);

  faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: 'assets/face_landmarker.task',
      delegate: isMobile ? 'CPU' : 'GPU'
    },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: true
  });
}

/* =========================================================
   ПОЗИЦИОНИРОВАНИЕ ОЧКОВ ПО МАТРИЦЕ ЛИЦА
   ========================================================= */

// Калибровка под ваши GLB-модели.
// Если очки слишком низко/высоко — меняйте OFFSET_Y
// Если слишком далеко/близко — OFFSET_Z
// Если маленькие/большие — SCALE
const CALIBRATION = {
  scale: 1.0,      // общий размер очков
  offsetX: 0.0,    // влево/вправо
  offsetY: 0.0,    // вверх/вниз (в единицах нормализованной модели)
  offsetZ: -0.02,  // вперёд/назад
  rotateX: 0.0,
  rotateY: 0.0,
  rotateZ: 0.0
};

const _faceMatrix = new THREE.Matrix4();
const _offsetMatrix = new THREE.Matrix4();
const _scaleVec = new THREE.Vector3(1, 1, 1);
const _offsetPos = new THREE.Vector3();
const _offsetQuat = new THREE.Quaternion();
const _offsetEuler = new THREE.Euler();

function buildOffsetMatrix() {
  _offsetEuler.set(CALIBRATION.rotateX, CALIBRATION.rotateY, CALIBRATION.rotateZ);
  _offsetQuat.setFromEuler(_offsetEuler);
  _offsetPos.set(CALIBRATION.offsetX, CALIBRATION.offsetY, CALIBRATION.offsetZ);
  _scaleVec.setScalar(CALIBRATION.scale);

  _offsetMatrix.compose(_offsetPos, _offsetQuat, _scaleVec);
}

function updateGlassesFromFace(faceMatrixArray) {
  if (!glassesGroup || !faceMatrixArray) return;

  // MediaPipe возвращает матрицу 4x4 в column-major — Three.js ждёт так же
  _faceMatrix.fromArray(faceMatrixArray);

  // Применяем матрицу лица + калибровочную поправку
  _faceMatrix.multiply(_offsetMatrix);

  // Учитываем, что видео зеркалится через CSS (scaleX(-1)).
  // Если очки уезжают в противоположную сторону при повороте головы —
  // раскомментируйте следующую строку:
  // _faceMatrix.multiply(new THREE.Matrix4().makeScale(-1, 1, 1));

  glassesGroup.matrix.copy(_faceMatrix);
  glassesGroup.matrixWorldNeedsUpdate = true;
}

/* =========================================================
   RENDER LOOP
   ========================================================= */
function animate() {
  requestAnimationFrame(animate);

  if (isRunning && faceLandmarker && video.readyState >= 2) {
    if (video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      const results = faceLandmarker.detectForVideo(video, performance.now());

      if (
        results.faceLandmarks?.length > 0 &&
        results.facialTransformationMatrixes?.length > 0
      ) {
        updateGlassesFromFace(results.facialTransformationMatrixes[0].data);
      }
    }
  }

  if (renderer && scene && camera) {
    renderer.render(scene, camera);
  }
}

/* =========================================================
   CAMERA START
   ========================================================= */
async function startCamera() {
  if (!overlay) { setHint('Ошибка: область предпросмотра не найдена.'); return; }

  try {
    setHint('Запрашиваем доступ к камере…');

    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'user',
        width: { ideal: 1280 },
        height: { ideal: 720 }
      },
      audio: false
    });

    video.srcObject = stream;
    await video.play();

    if (!faceLandmarker) {
      setHint('Загружаем модель лица…');
      await initFaceLandmarker();
    }

    if (!renderer) {
      initThree();
      buildOffsetMatrix();
    }

    isRunning = true;
    setHint('Камера включена. Наведите лицо в кадр.');
  } catch (e) {
    console.error(e);
    setHint('Нет доступа к камере. Разрешите доступ в браузере.');
  }
}

startBtn?.addEventListener('click', startCamera);

/* =========================================================
   MODEL SWITCH
   ========================================================= */
modelBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    modelBtns.forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentModelUrl = btn.dataset.model;
    if (scene) loadModel(currentModelUrl);
  });
});

/* =========================================================
   RESIZE
   ========================================================= */
function resizeRenderer() {
  if (!renderer || !overlay) return;
  const w = overlay.clientWidth;
  const h = overlay.clientHeight;
  if (w === 0 || h === 0) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resizeRenderer);

/* =========================================================
   STORES
   ========================================================= */
async function loadStores() {
  if (!storesList) return;

  try {
    const res = await fetch('data/stores.json');
    const stores = await res.json();

    const current = currentModelUrl.split('/').pop().replace('.glb', '');

    const matched = stores.filter((s) => {
      const models = s.models || (s.model ? [s.model] : null);
      if (!models) return true;
      return models.some((m) =>
        String(m).toLowerCase().includes(current.toLowerCase())
      );
    });

    renderStores(matched.length ? matched : stores);
  } catch (e) {
    console.error(e);
    storesList.innerHTML =
      '<p class="hint">Не удалось загрузить список магазинов.</p>';
  }
}

function renderStores(stores) {
  if (!storesList) return;

  storesList.innerHTML = stores
    .map(
      (s) => `
      <div class="store-card">
        <h3>${s.name || 'Магазин'}</h3>
        ${s.address ? `<p>${s.address}</p>` : ''}
        ${s.price ? `<p>Цена: ${s.price}</p>` : ''}
        ${s.phone ? `<p>Тел: ${s.phone}</p>` : ''}
        ${
          s.url
            ? `<a class="btn btn-secondary" style="margin-top:12px" href="${s.url}" target="_blank" rel="noopener">Перейти</a>`
            : ''
        }
      </div>`
    )
    .join('');
}

loadStores();