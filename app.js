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

const setHint = (text) => {
  if (hint) hint.textContent = text;
};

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
  if (!overlay) {
    console.error('Canvas #overlay не найден в DOM');
    return;
  }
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
    glassesGroup.traverse((obj) => {
      if (obj.isMesh) {
        obj.geometry?.dispose?.();
        if (Array.isArray(obj.material)) {
          obj.material.forEach((m) => m?.dispose?.());
        } else {
          obj.material?.dispose?.();
        }
      }
    });
    glassesGroup = null;
  }

  const loader = new GLTFLoader();
  loader.load(
    url,
    (gltf) => {
      glassesGroup = gltf.scene;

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

      // Начальный масштаб — подстроится при трекинге
      glassesGroup.scale.setScalar(0.001);
      glassesGroup.position.set(0, 0, 0);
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
   POSITIONING
   ========================================================= */
const _eyeL = new THREE.Vector3();
const _eyeR = new THREE.Vector3();
const _nose = new THREE.Vector3();
const _up = new THREE.Vector3();
const _right = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _basis = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _center = new THREE.Vector3();
const _noseOffset = new THREE.Vector3();

function lmToVec(lm, target) {
  // MediaPipe: x,y в 0..1 → NDC (-1..1), Y инвертируем
  target.set(lm.x * 2 - 1, -(lm.y * 2 - 1), 0);
  return target;
}

function updateGlassesPose(landmarks) {
  if (!glassesGroup) return;

  // 33 — внешний угол правого глаза (для пользователя)
  // 263 — внешний угол левого глаза
  // 168 — переносица
  const L = landmarks[33];
  const R = landmarks[263];
  const N = landmarks[168];

  lmToVec(L, _eyeL);
  lmToVec(R, _eyeR);
  lmToVec(N, _nose);

  const iod = _eyeL.distanceTo(_eyeR);
  if (iod < 0.0001) return;

  // Коэффициент масштаба (подстраивается под GLB)
  const SCALE_FACTOR = 1.15;
  const scale = iod * SCALE_FACTOR;

  _center.addVectors(_eyeL, _eyeR).multiplyScalar(0.5);
  _noseOffset.copy(_nose).sub(_center).multiplyScalar(0.35);

  const position = _center.clone().add(_noseOffset);
  position.z = -0.05;

  // Базис
  _right.copy(_eyeR).sub(_eyeL).normalize();
  _up.set(0, 1, 0);
  _forward.crossVectors(_right, _up).normalize();
  _up.crossVectors(_forward, _right).normalize();

  _basis.makeBasis(_right, _up, _forward);
  _quat.setFromRotationMatrix(_basis);

  glassesGroup.position.copy(position);
  glassesGroup.quaternion.copy(_quat);
  glassesGroup.scale.setScalar(scale);

  // Если модель смотрит задом наперёд — раскомментируйте:
  // glassesGroup.rotateY(Math.PI);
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
      if (results.faceLandmarks?.length > 0) {
        updateGlassesPose(results.faceLandmarks[0]);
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
  if (!overlay) {
    setHint('Ошибка: область предпросмотра не найдена.');
    return;
  }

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

    if (!renderer) initThree();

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