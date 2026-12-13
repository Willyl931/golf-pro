import { PoseLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

// Éléments DOM
const cameraVideo = document.getElementById("camera-stream");
const liveCanvas = document.getElementById("live-skeleton-canvas");
const playbackVideo = document.getElementById("playback-video");
const statusBar = document.getElementById("status-bar");
const btnSwitchCam = document.getElementById("btn-switch-cam");
const btnRecord = document.getElementById("btn-record");
const btnStopRecord = document.getElementById("btn-stop-record");
const btnAutoAddress = document.getElementById("btn-auto-address");
const btnReanalyze = document.getElementById("btn-reanalyze");
const btnStopAnalysis = document.getElementById("btn-stop-analysis");
const fileUpload = document.getElementById("file-upload");
const countdownOverlay = document.getElementById("countdown-overlay");
const recBadge = document.getElementById("rec-badge");
const addressLockBadge = document.getElementById("address-lock-badge");
const resultsSection = document.getElementById("results-section");
const aiFeedback = document.getElementById("ai-feedback");

// Barre de prévisualisation post-capture
const previewActions = document.getElementById("preview-actions");
const btnConfirmSend = document.getElementById("btn-confirm-send");
const btnRetryCapture = document.getElementById("btn-retry-capture");

// Paramètres
const settingsModal = document.getElementById("settings-modal");
const apiKeyInput = document.getElementById("api-key-input");
const handednessSelect = document.getElementById("handedness-select");
const clubSelect = document.getElementById("club-select");

// Historique
const historyModal = document.getElementById("history-modal");
const historyList = document.getElementById("history-list");
const btnHistory = document.getElementById("btn-history");
const btnCloseHistory = document.getElementById("btn-close-history");
const btnClearHistory = document.getElementById("btn-clear-history");

let currentStream = null;
let facingMode = "user";
let poseLandmarker = null;
let mediaRecorder = null;
let recordedChunks = [];
let recordTimeoutId = null;

// Boucle squelette temps réel & détection automatique d'adresse
let liveLoopId = null;
let lastLiveVideoTime = -1;
let autoAddressEnabled = false;
let addressHoldStart = null;
let prevLiveWrists = null;
let isCountingDown = false;
const ADDRESS_HOLD_MS = 1500; // 1.5s immobile à l'adresse déclenche la capture

// Conservation de la vidéo active pour pouvoir relancer l'analyse
let currentVideoUrl = null;
let ballPosNormalized = null; // { x, y } normalisé [0..1]
let lastKeyframes = null; // Cache des 4 frames clés

// Contrôle d'annulation de l'analyse
let isAnalysisCancelled = false;
let currentAbortController = null;

const HISTORY_STORAGE_KEY = "golfpro_swing_history_v1";

// Connexions anatomiques MediaPipe Pose
const POSE_CONNECTIONS = [
  [11, 12], // Épaules
  [11, 13], [13, 15], // Bras gauche
  [12, 14], [14, 16], // Bras droit
  [11, 23], [12, 24], // Flancs
  [23, 24], // Bassin
  [23, 25], [25, 27], // Jambe gauche
  [24, 26], [26, 28]  // Jambe droite
];

// Initialisation
async function init() {
  apiKeyInput.value = localStorage.getItem("gemini_api_key") || "";
  handednessSelect.value = localStorage.getItem("golf_handedness") || "right";
  clubSelect.value = localStorage.getItem("golf_club") || "Fer 7";

  await initMediaPipe();
  await startCamera();
}

// Signal sonore (bip Web Audio API sans fichier externe)
function playStartBeep(isCountdownTick = false) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    if (isCountdownTick) {
      osc.frequency.setValueAtTime(520, ctx.currentTime);
      gain.gain.setValueAtTime(0.18, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.13);
    } else {
      // Double bip aigu clair pour signaler le début de la capture
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(1174, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.32, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.34);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    }
  } catch (e) {}
}

// 1. Charger MediaPipe Pose Landmarker (modèle FULL haute précision)
async function initMediaPipe() {
  try {
    statusBar.textContent = "Chargement du modèle IA de posture haute précision...";
    const vision = await FilesetResolver.forVisionTasks(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
    );
    poseLandmarker = await PoseLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task",
        delegate: "GPU"
      },
      runningMode: "VIDEO",
      numPoses: 1,
      minPoseDetectionConfidence: 0.45,
      minPosePresenceConfidence: 0.45,
      minTrackingConfidence: 0.45
    });
    statusBar.textContent = "Modèle prêt !";
  } catch (err) {
    statusBar.textContent = "Erreur chargement modèle IA : " + err.message;
  }
}

// 2. Démarrer la caméra (Portrait ou Paysage automatique)
async function startCamera() {
  stopLiveSkeletonLoop();
  if (currentStream) {
    currentStream.getTracks().forEach(track => track.stop());
  }

  resetToCameraView();

  if (facingMode === "user") {
    cameraVideo.classList.add("mirror");
    liveCanvas.classList.add("mirror");
  } else {
    cameraVideo.classList.remove("mirror");
    liveCanvas.classList.remove("mirror");
  }

  try {
    currentStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: facingMode,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 60, min: 30 }
      },
      audio: false
    });
    cameraVideo.srcObject = currentStream;
    await cameraVideo.play().catch(() => {});
    statusBar.textContent = `Caméra ${facingMode === "user" ? "Avant (Selfie)" : "Arrière"} active — Squelette en direct.`;
    startLiveSkeletonLoop();
  } catch (err) {
    statusBar.textContent = "Erreur accès caméra : " + err.message;
  }
}

// Calque squelette biomécanique en temps réel sur la caméra
function startLiveSkeletonLoop() {
  stopLiveSkeletonLoop();
  lastLiveVideoTime = -1;

  const renderLive = () => {
    if (!currentStream || cameraVideo.classList.contains("hidden")) return;

    if (
      poseLandmarker &&
      cameraVideo.readyState >= 2 &&
      cameraVideo.videoWidth > 0 &&
      cameraVideo.currentTime !== lastLiveVideoTime
    ) {
      lastLiveVideoTime = cameraVideo.currentTime;
      const now = performance.now();
      const result = poseLandmarker.detectForVideo(cameraVideo, now);

      liveCanvas.width = cameraVideo.videoWidth;
      liveCanvas.height = cameraVideo.videoHeight;
      const ctx = liveCanvas.getContext("2d");
      ctx.clearRect(0, 0, liveCanvas.width, liveCanvas.height);

      if (result.landmarks && result.landmarks.length > 0) {
        const lm = result.landmarks[0];
        const isFramed = checkFullBodyFramed(lm);
        drawLiveSkeleton(ctx, lm, liveCanvas.width, liveCanvas.height, isFramed);

        if (autoAddressEnabled && !isCountingDown && (!mediaRecorder || mediaRecorder.state !== "recording")) {
          evaluateAutoAddress(lm, isFramed);
        }
      } else {
        addressHoldStart = null;
        prevLiveWrists = null;
        addressLockBadge.classList.add("hidden");
      }
    }

    liveLoopId = requestAnimationFrame(renderLive);
  };

  liveLoopId = requestAnimationFrame(renderLive);
}

function stopLiveSkeletonLoop() {
  if (liveLoopId) {
    cancelAnimationFrame(liveLoopId);
    liveLoopId = null;
  }
  const ctx = liveCanvas.getContext("2d");
  if (ctx) ctx.clearRect(0, 0, liveCanvas.width, liveCanvas.height);
}

function checkFullBodyFramed(lm) {
  const keyIndices = [11, 12, 15, 16, 23, 24, 25, 26];
  return keyIndices.every(i => {
    const pt = lm[i];
    return pt && (pt.visibility ?? 1) > 0.45 && pt.x > 0.04 && pt.x < 0.96 && pt.y > 0.04 && pt.y < 0.97;
  });
}

function drawLiveSkeleton(ctx, lm, width, height, isFramed) {
  const lineWidth = Math.max(2, Math.round(width / 180));
  const pointRadius = Math.max(3, Math.round(width / 110));

  ctx.strokeStyle = isFramed ? "#10b981" : "#facc15";
  ctx.lineWidth = lineWidth;

  for (const [i, j] of POSE_CONNECTIONS) {
    if (lm[i] && lm[j] && (lm[i].visibility ?? 1) > 0.35 && (lm[j].visibility ?? 1) > 0.35) {
      ctx.beginPath();
      ctx.moveTo(lm[i].x * width, lm[i].y * height);
      ctx.lineTo(lm[j].x * width, lm[j].y * height);
      ctx.stroke();
    }
  }

  const keyJoints = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
  ctx.fillStyle = isFramed ? "#facc15" : "#ef4444";
  for (const idx of keyJoints) {
    if (lm[idx] && (lm[idx].visibility ?? 1) > 0.35) {
      ctx.beginPath();
      ctx.arc(lm[idx].x * width, lm[idx].y * height, pointRadius, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
}

// Détection automatique de la position d'adresse (immobilité + mains basses)
function evaluateAutoAddress(lm, isFramed) {
  if (!isFramed) {
    addressHoldStart = null;
    prevLiveWrists = null;
    addressLockBadge.classList.add("hidden");
    return;
  }

  const wristX = (lm[15].x + lm[16].x) / 2;
  const wristY = (lm[15].y + lm[16].y) / 2;
  const midHipY = (lm[23].y + lm[24].y) / 2;
  const midShoulderY = (lm[11].y + lm[12].y) / 2;
  const torsoLen = Math.max(0.08, Math.abs(midHipY - midShoulderY));

  // Les mains doivent être basses (proches ou sous le niveau du bassin)
  const handsLow = wristY >= midHipY - torsoLen * 0.25;
  // Les deux poignets doivent être proches l'un de l'autre (mains sur le grip)
  const handsTogether = Math.hypot(lm[15].x - lm[16].x, lm[15].y - lm[16].y) < torsoLen * 0.65;

  let isStill = false;
  if (prevLiveWrists) {
    const move = Math.hypot(wristX - prevLiveWrists.x, wristY - prevLiveWrists.y) / torsoLen;
    isStill = move < 0.035;
  }
  prevLiveWrists = { x: wristX, y: wristY };

  if (handsLow && handsTogether && isStill) {
    if (!addressHoldStart) {
      addressHoldStart = performance.now();
    }
    const elapsed = performance.now() - addressHoldStart;
    const pct = Math.min(100, Math.round((elapsed / ADDRESS_HOLD_MS) * 100));
    addressLockBadge.textContent = `🎯 Adresse détectée (${pct}%) — Ne bouge plus...`;
    addressLockBadge.classList.remove("hidden");

    if (elapsed >= ADDRESS_HOLD_MS) {
      addressHoldStart = null;
      addressLockBadge.classList.add("hidden");
      btnRecord.disabled = true;
      btnSwitchCam.disabled = true;
      btnReanalyze.classList.add("hidden");
      startRecording();
    }
  } else {
    addressHoldStart = null;
    addressLockBadge.classList.add("hidden");
  }
}

function resetToCameraView() {
  playbackVideo.pause();
  playbackVideo.classList.add("hidden");
  previewActions.classList.add("hidden");
  cameraVideo.classList.remove("hidden");
  liveCanvas.classList.remove("hidden");
  document.getElementById("framing-guide").classList.remove("hidden");
  btnStopAnalysis.classList.add("hidden");
  btnStopRecord.classList.add("hidden");
  btnRecord.disabled = false;
  btnSwitchCam.disabled = false;
  updateReanalyzeVisibility();
  startLiveSkeletonLoop();
}

function updateReanalyzeVisibility() {
  if (currentVideoUrl) {
    btnReanalyze.classList.remove("hidden");
    btnReanalyze.disabled = false;
  } else {
    btnReanalyze.classList.add("hidden");
  }
}

function setCurrentVideoUrl(newUrl) {
  if (currentVideoUrl && currentVideoUrl !== newUrl) {
    URL.revokeObjectURL(currentVideoUrl);
  }
  currentVideoUrl = newUrl;
  ballPosNormalized = null;
  lastKeyframes = null;
  updateReanalyzeVisibility();
}

// Basculer caméra avant / arrière
btnSwitchCam.addEventListener("click", () => {
  facingMode = facingMode === "user" ? "environment" : "user";
  startCamera();
});

// Basculer le mode Auto-Adresse
btnAutoAddress.addEventListener("click", () => {
  autoAddressEnabled = !autoAddressEnabled;
  addressHoldStart = null;
  prevLiveWrists = null;
  addressLockBadge.classList.add("hidden");

  if (autoAddressEnabled) {
    btnAutoAddress.classList.add("active");
    btnAutoAddress.textContent = "🤖 Auto-Adresse : ON (Mets-toi à l'adresse)";
    statusBar.textContent = "Mode Auto-Adresse actif : place-toi devant la balle et reste immobile 1,5s.";
  } else {
    btnAutoAddress.classList.remove("active");
    btnAutoAddress.textContent = "🤖 Auto-Adresse : OFF";
    statusBar.textContent = "Mode Auto-Adresse désactivé.";
  }
});

// 3. Enregistrement manuel avec retardateur de 7 secondes
btnRecord.addEventListener("click", () => {
  if (!currentStream || isCountingDown) return;
  isCountingDown = true;
  btnRecord.disabled = true;
  btnSwitchCam.disabled = true;
  btnReanalyze.classList.add("hidden");

  let seconds = 7;
  countdownOverlay.textContent = seconds;
  countdownOverlay.classList.remove("hidden");
  playStartBeep(true);

  const timer = setInterval(() => {
    seconds--;
    if (seconds > 0) {
      countdownOverlay.textContent = seconds;
      if (seconds <= 3) playStartBeep(true);
    } else {
      clearInterval(timer);
      countdownOverlay.classList.add("hidden");
      isCountingDown = false;
      startRecording();
    }
  }, 1000);
});

function getSupportedMimeType() {
  const types = [
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
    "video/mp4"
  ];
  return types.find(type => MediaRecorder.isTypeSupported(type)) || "";
}

function startRecording() {
  if (!currentStream) return;
  recordedChunks = [];
  const mimeType = getSupportedMimeType();
  mediaRecorder = mimeType
    ? new MediaRecorder(currentStream, { mimeType })
    : new MediaRecorder(currentStream);

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) recordedChunks.push(e.data);
  };

  mediaRecorder.onstop = () => {
    if (recordTimeoutId) {
      clearTimeout(recordTimeoutId);
      recordTimeoutId = null;
    }
    recBadge.classList.add("hidden");
    btnStopRecord.classList.add("hidden");
    btnRecord.disabled = false;
    btnSwitchCam.disabled = false;

    const blobType = mediaRecorder.mimeType || mimeType || "video/webm";
    const blob = new Blob(recordedChunks, { type: blobType });
    const url = URL.createObjectURL(blob);
    setCurrentVideoUrl(url);

    // Basculer vers la prévisualisation vidéo avec contrôles
    stopLiveSkeletonLoop();
    cameraVideo.classList.add("hidden");
    liveCanvas.classList.add("hidden");
    document.getElementById("framing-guide").classList.add("hidden");
    playbackVideo.classList.remove("hidden");
    playbackVideo.loop = true;
    playbackVideo.src = currentVideoUrl;
    playbackVideo.play().catch(() => {});

    previewActions.classList.remove("hidden");
    statusBar.textContent = "Capture terminée. Prévisualise ton swing puis lance l'analyse.";
  };

  // Signal sonore de début de capture
  playStartBeep(false);

  mediaRecorder.start();
  recBadge.classList.remove("hidden");
  btnStopRecord.classList.remove("hidden");
  statusBar.textContent = "● Enregistrement en cours... Fais ton swing (ou clique sur Arrêter).";

  // Durée max de sécurité : 8 secondes (arrêtable avant à tout moment)
  recordTimeoutId = setTimeout(() => {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  }, 8000);
}

// Bouton Arrêter la capture manuellement
btnStopRecord.addEventListener("click", () => {
  if (mediaRecorder && mediaRecorder.state === "recording") {
    mediaRecorder.stop();
  }
});

// Actions de validation en prévisualisation
btnConfirmSend.addEventListener("click", () => {
  previewActions.classList.add("hidden");
  playbackVideo.pause();
  playbackVideo.loop = false;
  if (currentVideoUrl) {
    processVideo(currentVideoUrl);
  }
});

btnRetryCapture.addEventListener("click", () => {
  previewActions.classList.add("hidden");
  setCurrentVideoUrl(null);
  resetToCameraView();
  statusBar.textContent = "Prêt pour un nouvel essai.";
});

// Bouton Relancer l'analyse de la vidéo actuelle
btnReanalyze.addEventListener("click", () => {
  if (!currentVideoUrl) return;
  if (currentAbortController) {
    currentAbortController.abort();
    currentAbortController = null;
  }
  previewActions.classList.add("hidden");
  playbackVideo.pause();
  playbackVideo.loop = false;
  processVideo(currentVideoUrl);
});

// Bouton Stopper l'analyse
btnStopAnalysis.addEventListener("click", () => {
  isAnalysisCancelled = true;
  if (currentAbortController) {
    currentAbortController.abort();
    currentAbortController = null;
  }
  btnStopAnalysis.classList.add("hidden");
  btnRecord.disabled = false;
  btnSwitchCam.disabled = false;
  updateReanalyzeVisibility();
  statusBar.textContent = "🛑 Analyse interrompue.";
});

// 4. Import vidéo depuis la galerie (avec prévisualisation avant analyse)
fileUpload.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const videoUrl = URL.createObjectURL(file);
  setCurrentVideoUrl(videoUrl);
  fileUpload.value = "";

  stopLiveSkeletonLoop();
  cameraVideo.classList.add("hidden");
  liveCanvas.classList.add("hidden");
  document.getElementById("framing-guide").classList.add("hidden");
  playbackVideo.classList.remove("hidden");
  playbackVideo.loop = true;
  playbackVideo.src = currentVideoUrl;
  playbackVideo.play().catch(() => {});

  previewActions.classList.remove("hidden");
  statusBar.textContent = "Vidéo importée. Prévisualise puis clique sur Analyser ce swing.";
});

// Utilitaire fiable pour déplacer la tête de lecture vidéo et attendre le rendu de l'image
function seekVideo(videoEl, timeInSeconds) {
  const maxTime = Math.max(0, (videoEl.duration || 0) - 0.005);
  const targetTime = Math.max(0, Math.min(timeInSeconds, maxTime));

  if (Math.abs(videoEl.currentTime - targetTime) < 0.002 && videoEl.readyState >= 2) {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  return new Promise((resolve) => {
    let resolved = false;
    const done = () => {
      if (!resolved) {
        resolved = true;
        videoEl.removeEventListener("seeked", done);
        requestAnimationFrame(() => resolve());
      }
    };
    videoEl.addEventListener("seeked", done);
    videoEl.currentTime = targetTime;
    setTimeout(done, 650);
  });
}

// 5. Extraction du squelette image par image
async function processVideo(videoUrl) {
  if (!poseLandmarker) {
    statusBar.textContent = "Attends la fin du chargement du modèle IA...";
    return;
  }

  isAnalysisCancelled = false;
  stopLiveSkeletonLoop();
  btnStopAnalysis.classList.remove("hidden");
  btnReanalyze.classList.add("hidden");
  btnRecord.disabled = true;
  btnSwitchCam.disabled = true;

  try {
    statusBar.textContent = "Chargement de la vidéo...";
    cameraVideo.classList.add("hidden");
    liveCanvas.classList.add("hidden");
    document.getElementById("framing-guide").classList.add("hidden");
    playbackVideo.classList.remove("hidden");

    if (playbackVideo.src !== videoUrl) {
      playbackVideo.src = videoUrl;
      playbackVideo.load();
    }

    await new Promise((resolve) => {
      if (playbackVideo.readyState >= 2 && playbackVideo.duration && !isNaN(playbackVideo.duration)) {
        resolve();
      } else {
        playbackVideo.onloadeddata = () => resolve();
        setTimeout(resolve, 2500);
      }
    });

    try {
      await playbackVideo.play();
      playbackVideo.pause();
    } catch (e) {}

    const duration = playbackVideo.duration;
    if (!duration || isNaN(duration) || duration === Infinity) {
      statusBar.textContent = "Impossible de lire la durée de cette vidéo.";
      resetToCameraView();
      return;
    }

    // Échantillonnage haute fréquence adapté à la durée
    const step = Math.max(0.022, Math.min(0.032, duration / 240));
    const rawFrames = [];
    let lastTimestamp = 0;

    for (let time = 0; time < duration; time += step) {
      if (isAnalysisCancelled) return;

      const progress = Math.min(100, Math.round((time / duration) * 100));
      statusBar.textContent = `Analyse biomécanique en cours... (${progress}%)`;

      await seekVideo(playbackVideo, time);
      if (isAnalysisCancelled) return;

      if (playbackVideo.videoWidth === 0 || playbackVideo.videoHeight === 0) continue;

      const now = performance.now();
      const timestampMs = now > lastTimestamp ? now : lastTimestamp + 1;
      lastTimestamp = timestampMs;

      const result = poseLandmarker.detectForVideo(playbackVideo, timestampMs);

      if (result.landmarks && result.landmarks.length > 0) {
        const lm = result.landmarks[0];
        const wristsVisible = (lm[15].visibility ?? 1) > 0.3 && (lm[16].visibility ?? 1) > 0.3;
        if (!wristsVisible) continue;

        const wristY = (lm[15].y + lm[16].y) / 2;
        const wristX = (lm[15].x + lm[16].x) / 2;
        const midShoulderY = (lm[11].y + lm[12].y) / 2;
        const midHipY = (lm[23].y + lm[24].y) / 2;
        const torsoLen = Math.max(0.08, Math.abs(midHipY - midShoulderY));

        // Hauteur des poignets normalisée par rapport aux épaules
        const relWristHeight = (midShoulderY - wristY) / torsoLen;

        rawFrames.push({ time, landmarks: lm, wristY, wristX, torsoLen, relWristHeight });
      }
    }

    if (isAnalysisCancelled) return;

    if (rawFrames.length < 15) {
      statusBar.textContent = "Golfeur mal détecté. Recule un peu pour cadrer tout le corps.";
      btnStopAnalysis.classList.add("hidden");
      btnRecord.disabled = false;
      btnSwitchCam.disabled = false;
      updateReanalyzeVisibility();
      return;
    }

    await analyzeSwingPhases(rawFrames);
  } catch (err) {
    if (!isAnalysisCancelled) {
      statusBar.textContent = "Erreur lors de l'analyse vidéo : " + err.message;
      btnStopAnalysis.classList.add("hidden");
      btnRecord.disabled = false;
      btnSwitchCam.disabled = false;
      updateReanalyzeVisibility();
    }
  }
}

// Lissage léger des trajectoires et calcul des vitesses et accélérations
function computeKinematics(rawFrames) {
  const frames = rawFrames.map((f, idx) => {
    const prev = rawFrames[Math.max(0, idx - 1)];
    const next = rawFrames[Math.min(rawFrames.length - 1, idx + 1)];
    const smoothX = (prev.wristX + f.wristX + next.wristX) / 3;
    const smoothY = (prev.wristY + f.wristY + next.wristY) / 3;
    const smoothRelH = (prev.relWristHeight + f.relWristHeight + next.relWristHeight) / 3;
    return { ...f, smoothX, smoothY, smoothRelH, speed: 0 };
  });

  for (let i = 1; i < frames.length - 1; i++) {
    const dt = Math.max(0.01, frames[i + 1].time - frames[i - 1].time);
    const dist = Math.hypot(
      frames[i + 1].smoothX - frames[i - 1].smoothX,
      frames[i + 1].smoothY - frames[i - 1].smoothY
    );
    frames[i].speed = (dist / dt) / frames[i].torsoLen;
  }
  if (frames.length > 1) {
    frames[0].speed = frames[1].speed;
    frames[frames.length - 1].speed = frames[frames.length - 2].speed;
  }

  return frames;
}

// Estimation automatique de la position de la balle au sol à partir de l'adresse
function estimateBallPosition(lm) {
  const midHipY = (lm[23].y + lm[24].y) / 2;
  const midShoulderX = (lm[11].x + lm[12].x) / 2;
  const midShoulderY = (lm[11].y + lm[12].y) / 2;

  const torsoHeight = Math.max(0.08, Math.abs(midHipY - midShoulderY));
  const shoulderWidthX = Math.abs(lm[11].x - lm[12].x);

  const wristX = (lm[15].x + lm[16].x) / 2;
  const groundY = Math.min(
    0.96,
    Math.max(
      lm[27]?.y || 0,
      lm[28]?.y || 0,
      lm[31]?.y || 0,
      lm[32]?.y || 0
    )
  );

  const isFaceOn = shoulderWidthX > torsoHeight * 0.36;
  let ballX;

  if (isFaceOn) {
    ballX = wristX;
  } else {
    const handReachX = wristX - midShoulderX;
    ballX = wristX + handReachX * 0.55;
  }

  return {
    x: Math.max(0.05, Math.min(0.95, ballX)),
    y: Math.max(0.1, Math.min(0.96, groundY))
  };
}

// 6. Découpage précis des 4 phases (Adresse, Top, Impact, Finish)
async function analyzeSwingPhases(rawFrames) {
  if (isAnalysisCancelled) return;

  const frames = computeKinematics(rawFrames);
  const n = frames.length;
  const isRightHanded = handednessSelect.value === "right";

  // Étape A : Repérer le pic de vitesse de descente (Downswing)
  // On exclut le premier et le dernier 10% pour éviter les mouvements de mise en place
  const startMargin = Math.max(2, Math.floor(n * 0.08));
  const endMargin = Math.max(2, Math.floor(n * 0.10));
  let peakDownswingIdx = Math.floor(n / 2);
  let maxSpeed = -1;

  for (let i = startMargin; i < n - endMargin; i++) {
    // Lors du downswing d'un droitier, les mains descendent (dy > 0) et vont vers la gauche (dx < 0)
    const dirScore = frames[i].speed;
    if (dirScore > maxSpeed) {
      maxSpeed = dirScore;
      peakDownswingIdx = i;
    }
  }
  const peakTime = frames[peakDownswingIdx].time;

  // Étape B : Sommet du Backswing (Top) dans les 1.8s avant le pic de descente
  // Point où les poignets atteignent leur hauteur relative maximale + décélération de transition
  let topIndex = Math.max(1, peakDownswingIdx - 4);
  let bestTopScore = -Infinity;

  for (let i = 0; i < peakDownswingIdx; i++) {
    const dtToPeak = peakTime - frames[i].time;
    if (dtToPeak > 1.8) continue;
    if (dtToPeak < 0.05) break;

    const pauseBonus = 1 / (0.2 + frames[i].speed);
    const score = frames[i].smoothRelH * 4.0 + pauseBonus * 0.35;
    if (score > bestTopScore) {
      bestTopScore = score;
      topIndex = i;
    }
  }
  const topFrame = frames[topIndex];

  // Étape C : Adresse (zone la plus stable et basse AVANT le Top)
  let addressIndex = 0;
  let bestAddressScore = -Infinity;

  for (let i = 0; i < topIndex; i++) {
    if (topFrame.time - frames[i].time < 0.22) break;
    const stability = 1 / (0.12 + frames[i].speed);
    const lowHandsScore = frames[i].smoothY * 3.5;
    const score = lowHandsScore + stability * 0.5;
    if (score > bestAddressScore) {
      bestAddressScore = score;
      addressIndex = i;
    }
  }
  const addressFrame = frames[addressIndex];

  // Vérifier qu'un vrai backswing a eu lieu
  const swingLift = (addressFrame.smoothY - topFrame.smoothY) / addressFrame.torsoLen;
  if (swingLift < 0.16) {
    statusBar.textContent = "Aucun swing complet détecté. Assure-toi que tout le geste est filmé.";
    btnStopAnalysis.classList.add("hidden");
    btnRecord.disabled = false;
    btnSwitchCam.disabled = false;
    updateReanalyzeVisibility();
    return;
  }

  // Étape D : Impact dans les 0.08s à 0.65s après le Top
  // Retour des mains près de la position d'adresse avec vitesse élevée
  let impactIndex = Math.min(topIndex + 3, n - 1);
  let bestImpactScore = -Infinity;

  for (let i = topIndex + 1; i < n; i++) {
    const dtFromTop = frames[i].time - topFrame.time;
    if (dtFromTop < 0.08) continue;
    if (dtFromTop > 0.65) break;

    const distToAddress = Math.hypot(
      frames[i].smoothX - addressFrame.smoothX,
      frames[i].smoothY - addressFrame.smoothY
    ) / addressFrame.torsoLen;

    const normSpeed = frames[i].speed / Math.max(0.1, maxSpeed);
    const score = normSpeed * 1.5 - distToAddress * 2.8;

    if (score > bestImpactScore) {
      bestImpactScore = score;
      impactIndex = i;
    }
  }
  const impactFrame = frames[impactIndex];

  // Étape E : Finish entre 0.30s et 1.60s après l'Impact
  // Mains hautes côté cible avec décélération finale
  let finishIndex = Math.min(impactIndex + 4, n - 1);
  let bestFinishScore = -Infinity;

  for (let i = impactIndex + 1; i < n; i++) {
    const dtFromImpact = frames[i].time - impactFrame.time;
    if (dtFromImpact < 0.30) continue;
    if (dtFromImpact > 1.60) break;

    const highHandsScore = frames[i].smoothRelH * 2.8;
    const settleScore = 1 / (0.20 + frames[i].speed);
    // En vue de face, les mains finissent côté cible (gauche pour droitier, droite pour gaucher)
    const targetSideShift = isRightHanded
      ? (addressFrame.smoothX - frames[i].smoothX)
      : (frames[i].smoothX - addressFrame.smoothX);
    const score = highHandsScore + settleScore * 0.4 + targetSideShift * 1.5;

    if (score > bestFinishScore) {
      bestFinishScore = score;
      finishIndex = i;
    }
  }
  const finishFrame = frames[finishIndex];

  if (!ballPosNormalized) {
    ballPosNormalized = estimateBallPosition(addressFrame.landmarks);
  }

  // Calculs des métriques biomécaniques améliorées (avec référence à l'adresse pour la rotation)
  const addressMetrics = computeMetrics(addressFrame.landmarks, null);
  const topMetrics = computeMetrics(topFrame.landmarks, addressFrame.landmarks);
  const impactMetrics = computeMetrics(impactFrame.landmarks, addressFrame.landmarks);
  const finishMetrics = computeMetrics(finishFrame.landmarks, addressFrame.landmarks);

  lastKeyframes = {
    address: addressFrame,
    top: topFrame,
    impact: impactFrame,
    finish: finishFrame
  };

  // Dessiner les 4 images clés avec squelette + rond de la balle
  const [imgAddress, imgTop, imgImpact, imgFinish] = await renderAllKeyframes();

  if (isAnalysisCancelled) return;

  document.getElementById("metrics-address").textContent =
    `Buste: ${addressMetrics.spineAngle}° | Genou av.: ${addressMetrics.leadKneeAngle}°`;
  document.getElementById("metrics-top").textContent =
    `Bras av.: ${topMetrics.leadArmAngle}° | Rot. ép.: ${topMetrics.shoulderTurn}°`;
  document.getElementById("metrics-impact").textContent =
    `Buste: ${impactMetrics.spineAngle}° | Genou av.: ${impactMetrics.leadKneeAngle}°`;
  document.getElementById("metrics-finish").textContent =
    `Buste: ${finishMetrics.spineAngle}° | Genou av.: ${finishMetrics.leadKneeAngle}°`;

  resultsSection.classList.remove("hidden");
  statusBar.textContent = "Analyse biomécanique terminée ! Consultation du Coach...";

  const metricsBundle = {
    address: addressMetrics,
    top: topMetrics,
    impact: impactMetrics,
    finish: finishMetrics
  };

  await askGeminiCoach(
    metricsBundle,
    [imgAddress, imgTop, imgImpact, imgFinish]
  );

  if (!isAnalysisCancelled) {
    btnStopAnalysis.classList.add("hidden");
    btnRecord.disabled = false;
    btnSwitchCam.disabled = false;
    updateReanalyzeVisibility();
  }
}

async function renderAllKeyframes() {
  if (!lastKeyframes) return [];
  const imgAddress = await drawKeyframe(lastKeyframes.address, "canvas-address");
  const imgTop = await drawKeyframe(lastKeyframes.top, "canvas-top");
  const imgImpact = await drawKeyframe(lastKeyframes.impact, "canvas-impact");
  const imgFinish = await drawKeyframe(lastKeyframes.finish, "canvas-finish");
  return [imgAddress, imgTop, imgImpact, imgFinish];
}

// Permettre à l'utilisateur de toucher l'image 1 (Adresse) pour déplacer le rond de la balle
document.getElementById("canvas-address").addEventListener("click", async (e) => {
  if (!lastKeyframes) return;
  const rect = e.target.getBoundingClientRect();
  const x = (e.clientX - rect.left) / rect.width;
  const y = (e.clientY - rect.top) / rect.height;
  ballPosNormalized = {
    x: Math.max(0.03, Math.min(0.97, x)),
    y: Math.max(0.03, Math.min(0.97, y))
  };
  await renderAllKeyframes();
  statusBar.textContent = "Position de la balle mise à jour !";
});

// Calcul de l'angle ABC en degrés (sommet en B)
function calculateJointAngle(a, b, c) {
  const abX = a.x - b.x;
  const abY = a.y - b.y;
  const cbX = c.x - b.x;
  const cbY = c.y - b.y;

  const dot = abX * cbX + abY * cbY;
  const magAB = Math.hypot(abX, abY);
  const magCB = Math.hypot(cbX, cbY);

  if (magAB === 0 || magCB === 0) return 0;
  const cosAngle = Math.max(-1, Math.min(1, dot / (magAB * magCB)));
  return Math.round(Math.acos(cosAngle) * (180 / Math.PI));
}

// Calcul des métriques biomécaniques de haute précision
function computeMetrics(lm, addressLm) {
  const midHipX = (lm[23].x + lm[24].x) / 2;
  const midHipY = (lm[23].y + lm[24].y) / 2;
  const midShoulderX = (lm[11].x + lm[12].x) / 2;
  const midShoulderY = (lm[11].y + lm[12].y) / 2;

  // Inclinaison du buste par rapport à la verticale
  const dx = midShoulderX - midHipX;
  const dy = midHipY - midShoulderY;
  const spineAngle = Math.round(Math.abs(Math.atan2(dx, dy) * (180 / Math.PI)));

  const isRightHanded = handednessSelect.value === "right";
  // Bras avant (gauche pour droitier, droit pour gaucher)
  const shoulder = isRightHanded ? lm[11] : lm[12];
  const elbow = isRightHanded ? lm[13] : lm[14];
  const wrist = isRightHanded ? lm[15] : lm[16];
  const leadArmAngle = calculateJointAngle(shoulder, elbow, wrist);

  // Genou avant (gauche pour droitier, droit pour gaucher)
  const leadHip = isRightHanded ? lm[23] : lm[24];
  const leadKnee = isRightHanded ? lm[25] : lm[26];
  const leadAnkle = isRightHanded ? lm[27] : lm[28];
  const leadKneeAngle = calculateJointAngle(leadHip, leadKnee, leadAnkle);

  // Estimation de la rotation des épaules par rapport à l'adresse (cos^-1 du raccourcissement projeté)
  let shoulderTurn = 0;
  if (addressLm) {
    const addrShoulderWidth = Math.hypot(
      addressLm[11].x - addressLm[12].x,
      addressLm[11].y - addressLm[12].y
    );
    const currShoulderWidth = Math.hypot(
      lm[11].x - lm[12].x,
      lm[11].y - lm[12].y
    );
    if (addrShoulderWidth > 0.02) {
      const ratio = Math.max(0, Math.min(1, currShoulderWidth / addrShoulderWidth));
      shoulderTurn = Math.round(Math.acos(ratio) * (180 / Math.PI));
    }
  }

  return { spineAngle, leadArmAngle, leadKneeAngle, shoulderTurn };
}

// Dessiner le rond de la balle sur un canvas
function drawBallCircle(ctx, width, height) {
  if (!ballPosNormalized) return;
  const bx = ballPosNormalized.x * width;
  const by = ballPosNormalized.y * height;
  const ballRadius = Math.max(5, Math.round(width / 55));
  const ringRadius = ballRadius * 2.1;

  ctx.save();
  ctx.beginPath();
  ctx.arc(bx, by, ringRadius, 0, 2 * Math.PI);
  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = Math.max(2, Math.round(width / 160));
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(bx, by, ballRadius, 0, 2 * Math.PI);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

// Dessiner l'image clé + squelette + rond de la balle sur le canvas
async function drawKeyframe(frame, canvasId) {
  await seekVideo(playbackVideo, frame.time);

  const canvas = document.getElementById(canvasId);
  const width = playbackVideo.videoWidth || 360;
  const height = playbackVideo.videoHeight || 640;
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  ctx.drawImage(playbackVideo, 0, 0, width, height);

  const lm = frame.landmarks;
  const lineWidth = Math.max(2, Math.round(width / 140));
  const pointRadius = Math.max(3, Math.round(width / 90));

  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = lineWidth;
  for (const [i, j] of POSE_CONNECTIONS) {
    if (lm[i] && lm[j]) {
      ctx.beginPath();
      ctx.moveTo(lm[i].x * width, lm[i].y * height);
      ctx.lineTo(lm[j].x * width, lm[j].y * height);
      ctx.stroke();
    }
  }

  const keyJoints = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
  ctx.fillStyle = "#facc15";
  for (const idx of keyJoints) {
    if (lm[idx]) {
      ctx.beginPath();
      ctx.arc(lm[idx].x * width, lm[idx].y * height, pointRadius, 0, 2 * Math.PI);
      ctx.fill();
    }
  }

  drawBallCircle(ctx, width, height);

  return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
}

// 7. Appel à l'API Google Gemini avec les 4 images + sauvegarde dans l'historique
async function askGeminiCoach(metrics, base64Images) {
  const apiKey = localStorage.getItem("gemini_api_key");
  if (!apiKey) {
    aiFeedback.textContent = "⚠️ Ajoute ta clé API Gemini dans les paramètres (⚙️ en haut à droite) pour recevoir l'analyse du coach.";
    saveSwingToHistory(metrics, base64Images, "<p>Clé API non configurée lors de cette capture.</p>");
    return;
  }

  currentAbortController = new AbortController();

  const hand = handednessSelect.value === "right" ? "Droitier" : "Gaucher";
  const club = clubSelect.value;
  const spineDiff = metrics.impact.spineAngle - metrics.address.spineAngle;
  const formattedDiff = spineDiff >= 0 ? `+${spineDiff}°` : `${spineDiff}°`;

  const prompt = `Tu es un coach de golf professionnel.
Analyse ces 4 images clés d'un swing de golf (1: Adresse, 2: Sommet du backswing, 3: Impact, 4: Finish) avec le squelette et le repère de la balle superposés.
Profil du joueur : ${hand}, club utilisé : ${club}.
Données biomécaniques mesurées :
- Inclinaison du buste à l'adresse : ${metrics.address.spineAngle}° (Genou avant : ${metrics.address.leadKneeAngle}°)
- Sommet du backswing : Angle bras avant = ${metrics.top.leadArmAngle}°, Rotation épaules estimée = ${metrics.top.shoulderTurn}°
- Inclinaison du buste à l'impact : ${metrics.impact.spineAngle}° (Différence vs adresse : ${formattedDiff}, Genou avant : ${metrics.impact.leadKneeAngle}°)
- Finish : Inclinaison buste = ${metrics.finish.spineAngle}°, Genou avant = ${metrics.finish.leadKneeAngle}°

RÈGLES STRICTES DE FORMATAGE :
- Ne fais AUCUNE phrase d'introduction ni de conclusion (pas de "Bonjour", pas de "En tant que coach", pas de "Voici tes priorités"). Commence directement par le point 1.
- N'utilise JAMAIS de Markdown (aucun #, aucun *, aucun symbole LaTeX $).
- Utilise UNIQUEMENT des balises HTML simples (<div class="point-card">, <h3>, <p>, <strong>) en respectant EXACTEMENT ce modèle pour les 2 défauts prioritaires :

<div class="point-card">
  <h3>1. [Titre court du défaut]</h3>
  <p><strong>Le problème :</strong> [Description claire]</p>
  <p><strong>La cause :</strong> [Explication biomécanique]</p>
  <p><strong>Impact sur la balle :</strong> [Ex: Slice, top, gratte et pourquoi]</p>
  <p><strong>Comment le corriger :</strong> [1 exercice concret et simple au practice]</p>
</div>

<div class="point-card">
  <h3>2. [Titre court du défaut]</h3>
  <p><strong>Le problème :</strong> [Description claire]</p>
  <p><strong>La cause :</strong> [Explication biomécanique]</p>
  <p><strong>Impact sur la balle :</strong> [Ex: Slice, top, gratte et pourquoi]</p>
  <p><strong>Comment le corriger :</strong> [1 exercice concret et simple au practice]</p>
</div>`;

  const modelsToTry = [
    "gemini-2.5-flash",
    "gemini-3-flash-preview",
    "gemini-2.5-pro"
  ];

  const requestBody = JSON.stringify({
    contents: [
      {
        parts: [
          { text: prompt },
          { inline_data: { mime_type: "image/jpeg", data: base64Images[0] } },
          { inline_data: { mime_type: "image/jpeg", data: base64Images[1] } },
          { inline_data: { mime_type: "image/jpeg", data: base64Images[2] } },
          { inline_data: { mime_type: "image/jpeg", data: base64Images[3] } }
        ]
      }
    ]
  });

  try {
    for (let i = 0; i < modelsToTry.length; i++) {
      if (isAnalysisCancelled) return;

      const model = modelsToTry[i];
      aiFeedback.textContent = `Le coach analyse tes 4 images (modèle : ${model})...`;

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: currentAbortController.signal,
          body: requestBody
        }
      );

      const data = await response.json();

      if (!data.error && data.candidates && data.candidates.length > 0) {
        const cleanHtml = data.candidates[0].content.parts[0].text.replace(/```html|```/g, "").trim();
        aiFeedback.innerHTML = cleanHtml;
        statusBar.textContent = "Diagnostic prêt et sauvegardé dans l'historique !";
        saveSwingToHistory(metrics, base64Images, cleanHtml);
        return;
      }

      const errMsg = data.error ? data.error.message : "Erreur inconnue";
      const canFallback =
        response.status === 503 ||
        response.status === 429 ||
        response.status === 404 ||
        errMsg.toLowerCase().includes("high demand") ||
        errMsg.toLowerCase().includes("overloaded") ||
        errMsg.toLowerCase().includes("not found");

      if (canFallback && i < modelsToTry.length - 1) {
        aiFeedback.textContent = `${model} indisponible, bascule automatique sur ${modelsToTry[i + 1]}...`;
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }

      aiFeedback.textContent = "Erreur API Gemini : " + errMsg;
      return;
    }
  } catch (err) {
    if (err.name === "AbortError") {
      aiFeedback.textContent = "Analyse annulée par l'utilisateur.";
    } else {
      aiFeedback.textContent = "Erreur réseau : " + err.message;
    }
  } finally {
    currentAbortController = null;
  }
}

// 8. Gestion de l'historique local des captures et problèmes rencontrés
function getSwingHistory() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || "[]");
  } catch (e) {
    return [];
  }
}

function extractIssueTitles(feedbackHtml) {
  const temp = document.createElement("div");
  temp.innerHTML = feedbackHtml;
  const headings = Array.from(temp.querySelectorAll("h3")).map(h => h.textContent.trim());
  return headings.length > 0 ? headings : ["Analyse biomécanique enregistrée"];
}

function saveSwingToHistory(metrics, base64Images, feedbackHtml) {
  const history = getSwingHistory();
  const entry = {
    id: Date.now(),
    date: new Date().toLocaleString("fr-FR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }),
    club: clubSelect.value,
    handedness: handednessSelect.value === "right" ? "Droitier" : "Gaucher",
    metrics,
    issues: extractIssueTitles(feedbackHtml),
    feedbackHtml,
    images: base64Images
  };

  history.unshift(entry);
  // Conserver les 15 dernières sessions pour éviter de saturer le localStorage
  const trimmed = history.slice(0, 15);
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(trimmed));
  } catch (e) {
    // Si le stockage est plein, garder les 5 plus récents
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(trimmed.slice(0, 5)));
    } catch (err) {}
  }
}

function renderHistoryList() {
  const history = getSwingHistory();
  if (history.length === 0) {
    historyList.innerHTML = `<p class="empty-history">Aucune analyse enregistrée pour le moment.</p>`;
    return;
  }

  historyList.innerHTML = "";
  history.forEach((item) => {
    const card = document.createElement("div");
    card.className = "history-item";
    const issuesText = item.issues.join(" • ");
    card.innerHTML = `
      <div class="history-item-top">
        <span>📅 ${item.date} — ${item.club}</span>
        <span>${item.handedness}</span>
      </div>
      <div class="history-item-metrics">
        Buste Adr/Imp : ${item.metrics.address.spineAngle}° / ${item.metrics.impact.spineAngle}° • Bras av. : ${item.metrics.top.leadArmAngle}° • Rot. ép. : ${item.metrics.top.shoulderTurn || 0}°
      </div>
      <div class="history-item-issues">⚠️ ${issuesText}</div>
      <div class="history-item-actions">
        <button class="history-load-btn" data-id="${item.id}">👁️ Revoir cette analyse</button>
      </div>
    `;
    historyList.appendChild(card);
  });

  historyList.querySelectorAll(".history-load-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.getAttribute("data-id"));
      const entry = getSwingHistory().find(h => h.id === id);
      if (entry) {
        loadHistoryEntry(entry);
        historyModal.classList.add("hidden");
      }
    });
  });
}

function loadHistoryEntry(entry) {
  lastKeyframes = null; // Désactive le déplacement de balle sur une archive statique
  const canvasIds = ["canvas-address", "canvas-top", "canvas-impact", "canvas-finish"];

  entry.images.forEach((b64, idx) => {
    if (!b64) return;
    const canvas = document.getElementById(canvasIds[idx]);
    const img = new Image();
    img.onload = () => {
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
    };
    img.src = "data:image/jpeg;base64," + b64;
  });

  document.getElementById("metrics-address").textContent =
    `Buste: ${entry.metrics.address.spineAngle}° | Genou av.: ${entry.metrics.address.leadKneeAngle || "-"}°`;
  document.getElementById("metrics-top").textContent =
    `Bras av.: ${entry.metrics.top.leadArmAngle}° | Rot. ép.: ${entry.metrics.top.shoulderTurn || "-"}°`;
  document.getElementById("metrics-impact").textContent =
    `Buste: ${entry.metrics.impact.spineAngle}° | Genou av.: ${entry.metrics.impact.leadKneeAngle || "-"}°`;
  document.getElementById("metrics-finish").textContent =
    `Buste: ${entry.metrics.finish.spineAngle}° | Genou av.: ${entry.metrics.finish.leadKneeAngle || "-"}°`;

  aiFeedback.innerHTML = entry.feedbackHtml;
  resultsSection.classList.remove("hidden");
  resultsSection.scrollIntoView({ behavior: "smooth" });
  statusBar.textContent = `Archive chargée (${entry.date} — ${entry.club}).`;
}

btnHistory.addEventListener("click", () => {
  renderHistoryList();
  historyModal.classList.remove("hidden");
});

btnCloseHistory.addEventListener("click", () => {
  historyModal.classList.add("hidden");
});

btnClearHistory.addEventListener("click", () => {
  localStorage.removeItem(HISTORY_STORAGE_KEY);
  renderHistoryList();
});

// Gestion de la modale Paramètres
document.getElementById("btn-settings").addEventListener("click", () => {
  settingsModal.classList.remove("hidden");
});

document.getElementById("btn-close-settings").addEventListener("click", () => {
  settingsModal.classList.add("hidden");
});

document.getElementById("btn-save-settings").addEventListener("click", () => {
  localStorage.setItem("gemini_api_key", apiKeyInput.value.trim());
  localStorage.setItem("golf_handedness", handednessSelect.value);
  localStorage.setItem("golf_club", clubSelect.value);
  settingsModal.classList.add("hidden");
  statusBar.textContent = "Paramètres enregistrés !";
});

init();