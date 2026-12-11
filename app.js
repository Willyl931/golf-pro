import { PoseLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

// Éléments DOM
const cameraVideo = document.getElementById("camera-stream");
const playbackVideo = document.getElementById("playback-video");
const statusBar = document.getElementById("status-bar");
const btnSwitchCam = document.getElementById("btn-switch-cam");
const btnRecord = document.getElementById("btn-record");
const btnReanalyze = document.getElementById("btn-reanalyze");
const btnStopAnalysis = document.getElementById("btn-stop-analysis");
const fileUpload = document.getElementById("file-upload");
const countdownOverlay = document.getElementById("countdown-overlay");
const recBadge = document.getElementById("rec-badge");
const resultsSection = document.getElementById("results-section");
const aiFeedback = document.getElementById("ai-feedback");

// Modale de validation post-capture
const reviewModal = document.getElementById("review-modal");
const btnConfirmSend = document.getElementById("btn-confirm-send");
const btnRetryCapture = document.getElementById("btn-retry-capture");

// Paramètres
const settingsModal = document.getElementById("settings-modal");
const apiKeyInput = document.getElementById("api-key-input");
const handednessSelect = document.getElementById("handedness-select");
const clubSelect = document.getElementById("club-select");

let currentStream = null;
let facingMode = "user";
let poseLandmarker = null;
let mediaRecorder = null;
let recordedChunks = [];

// Conservation de la vidéo active pour pouvoir relancer l'analyse
let currentVideoUrl = null;
let ballPosNormalized = null; // { x, y } normalisé [0..1]
let lastKeyframes = null; // Cache des 4 frames clés pour redessiner le rond de la balle instantanément

// Contrôle d'annulation de l'analyse
let isAnalysisCancelled = false;
let currentAbortController = null;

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

// 2. Démarrer la caméra (Avant ou Arrière)
async function startCamera() {
  if (currentStream) {
    currentStream.getTracks().forEach(track => track.stop());
  }

  resetToCameraView();

  if (facingMode === "user") {
    cameraVideo.classList.add("mirror");
  } else {
    cameraVideo.classList.remove("mirror");
  }

  try {
    currentStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: facingMode,
        frameRate: { ideal: 60, min: 30 }
      },
      audio: false
    });
    cameraVideo.srcObject = currentStream;
    statusBar.textContent = `Caméra ${facingMode === "user" ? "Avant (Selfie)" : "Arrière"} active.`;
  } catch (err) {
    statusBar.textContent = "Erreur accès caméra : " + err.message;
  }
}

function resetToCameraView() {
  playbackVideo.pause();
  playbackVideo.classList.add("hidden");
  cameraVideo.classList.remove("hidden");
  document.getElementById("framing-guide").classList.remove("hidden");
  btnStopAnalysis.classList.add("hidden");
  btnRecord.disabled = false;
  btnSwitchCam.disabled = false;
  updateReanalyzeVisibility();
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

// 3. Enregistrement avec retardateur de 7 secondes
btnRecord.addEventListener("click", () => {
  if (!currentStream) return;
  btnRecord.disabled = true;
  btnSwitchCam.disabled = true;
  btnReanalyze.classList.add("hidden");

  let seconds = 7;
  countdownOverlay.textContent = seconds;
  countdownOverlay.classList.remove("hidden");

  const timer = setInterval(() => {
    seconds--;
    if (seconds > 0) {
      countdownOverlay.textContent = seconds;
    } else {
      clearInterval(timer);
      countdownOverlay.classList.add("hidden");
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
  recordedChunks = [];
  const mimeType = getSupportedMimeType();
  mediaRecorder = mimeType
    ? new MediaRecorder(currentStream, { mimeType })
    : new MediaRecorder(currentStream);

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) recordedChunks.push(e.data);
  };

  mediaRecorder.onstop = () => {
    recBadge.classList.add("hidden");
    btnRecord.disabled = false;
    btnSwitchCam.disabled = false;
    const blobType = mediaRecorder.mimeType || mimeType || "video/webm";
    const blob = new Blob(recordedChunks, { type: blobType });
    const url = URL.createObjectURL(blob);
    setCurrentVideoUrl(url);

    cameraVideo.classList.add("hidden");
    document.getElementById("framing-guide").classList.add("hidden");
    playbackVideo.classList.remove("hidden");
    playbackVideo.loop = true;
    playbackVideo.src = currentVideoUrl;
    playbackVideo.play().catch(() => {});

    statusBar.textContent = "Capture terminée. En attente de confirmation...";
    reviewModal.classList.remove("hidden");
  };

  mediaRecorder.start();
  recBadge.classList.remove("hidden");
  statusBar.textContent = "Enregistrement en cours (6 sec)... Fais ton swing !";

  setTimeout(() => {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  }, 6000);
}

// Actions de la fenêtre de confirmation post-capture
btnConfirmSend.addEventListener("click", () => {
  reviewModal.classList.add("hidden");
  playbackVideo.pause();
  playbackVideo.loop = false;
  if (currentVideoUrl) {
    processVideo(currentVideoUrl);
  }
});

btnRetryCapture.addEventListener("click", () => {
  reviewModal.classList.add("hidden");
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

// 4. Import vidéo depuis la galerie
fileUpload.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const videoUrl = URL.createObjectURL(file);
  setCurrentVideoUrl(videoUrl);
  playbackVideo.loop = false;
  fileUpload.value = "";
  processVideo(currentVideoUrl);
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
  btnStopAnalysis.classList.remove("hidden");
  btnReanalyze.classList.add("hidden");
  btnRecord.disabled = true;
  btnSwitchCam.disabled = true;

  try {
    statusBar.textContent = "Chargement de la vidéo...";
    cameraVideo.classList.add("hidden");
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

    // Échantillonnage haute fréquence adapté à la durée (30 à 40 images/seconde)
    const step = Math.max(0.025, Math.min(0.035, duration / 220));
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
        // Vérifier que les poignets et les épaules sont bien visibles
        const wristsVisible = (lm[15].visibility ?? 1) > 0.3 && (lm[16].visibility ?? 1) > 0.3;
        if (!wristsVisible) continue;

        const wristY = (lm[15].y + lm[16].y) / 2;
        const wristX = (lm[15].x + lm[16].x) / 2;
        const midShoulderY = (lm[11].y + lm[12].y) / 2;
        const midHipY = (lm[23].y + lm[24].y) / 2;
        const torsoLen = Math.max(0.08, Math.abs(midHipY - midShoulderY));

        rawFrames.push({ time, landmarks: lm, wristY, wristX, torsoLen });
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

// Lissage léger des trajectoires et calcul des vitesses
function computeKinematics(rawFrames) {
  const frames = rawFrames.map((f, idx) => {
    const prev = rawFrames[Math.max(0, idx - 1)];
    const next = rawFrames[Math.min(rawFrames.length - 1, idx + 1)];
    const smoothX = (prev.wristX + f.wristX + next.wristX) / 3;
    const smoothY = (prev.wristY + f.wristY + next.wristY) / 3;
    return { ...f, smoothX, smoothY, speed: 0 };
  });

  for (let i = 1; i < frames.length - 1; i++) {
    const dt = Math.max(0.01, frames[i + 1].time - frames[i - 1].time);
    const dist = Math.hypot(
      frames[i + 1].smoothX - frames[i - 1].smoothX,
      frames[i + 1].smoothY - frames[i - 1].smoothY
    );
    frames[i].speed = (dist / dt) / frames[i].torsoLen; // Vitesse normalisée par taille du buste
  }
  if (frames.length > 1) {
    frames[0].speed = frames[1].speed;
    frames[frames.length - 1].speed = frames[frames.length - 2].speed;
  }

  return frames;
}

// Estimation automatique de la position de la balle au sol à partir de l'adresse
function estimateBallPosition(lm) {
  const midHipX = (lm[23].x + lm[24].x) / 2;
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

  // Vue de face (Face-On) vs vue de profil (Down-The-Line)
  const isFaceOn = shoulderWidthX > torsoHeight * 0.36;
  let ballX;

  if (isFaceOn) {
    ballX = wristX;
  } else {
    // De profil : la balle est devant les pointes de pieds, dans le prolongement des mains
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

  // Étape A : Repérer le pic de vitesse de descente (Downswing)
  const margin = Math.max(2, Math.floor(n * 0.05));
  let peakDownswingIdx = Math.floor(n / 2);
  let maxSpeed = -1;

  for (let i = margin; i < n - margin; i++) {
    if (frames[i].speed > maxSpeed) {
      maxSpeed = frames[i].speed;
      peakDownswingIdx = i;
    }
  }
  const peakTime = frames[peakDownswingIdx].time;

  // Étape B : Sommet du Backswing (Top) dans les 1.8s avant le pic de descente
  // Point où les poignets sont les plus hauts (smoothY minimal) avant l'accélération
  let topIndex = Math.max(1, peakDownswingIdx - 4);
  let minWristY = Infinity;

  for (let i = 0; i < peakDownswingIdx; i++) {
    if (peakTime - frames[i].time > 1.8) continue;
    if (peakTime - frames[i].time < 0.06) break;

    if (frames[i].smoothY < minWristY) {
      minWristY = frames[i].smoothY;
      topIndex = i;
    }
  }
  const topFrame = frames[topIndex];

  // Étape C : Adresse (zone la plus stable et basse AVANT le Top)
  let addressIndex = 0;
  let bestAddressScore = -Infinity;

  for (let i = 0; i < topIndex; i++) {
    if (topFrame.time - frames[i].time < 0.2) break;
    // On favorise les mains basses (smoothY élevé) et une vitesse quasi nulle
    const stability = 1 / (0.15 + frames[i].speed);
    const heightScore = frames[i].smoothY * 3.0;
    const score = heightScore + stability * 0.4;
    if (score > bestAddressScore) {
      bestAddressScore = score;
      addressIndex = i;
    }
  }
  const addressFrame = frames[addressIndex];

  // Vérifier qu'un vrai backswing a eu lieu (amplitude verticale des mains)
  const swingLift = (addressFrame.smoothY - topFrame.smoothY) / addressFrame.torsoLen;
  if (swingLift < 0.15) {
    statusBar.textContent = "Aucun swing complet détecté. Assure-toi que tout le geste est filmé.";
    btnStopAnalysis.classList.add("hidden");
    btnRecord.disabled = false;
    btnSwitchCam.disabled = false;
    updateReanalyzeVisibility();
    return;
  }

  // Étape D : Impact dans les 0.10s à 0.70s après le Top
  // Combinaison de la vitesse maximale et du retour des mains à la position d'adresse
  let impactIndex = Math.min(topIndex + 3, n - 1);
  let bestImpactScore = -Infinity;

  for (let i = topIndex + 1; i < n; i++) {
    const dtFromTop = frames[i].time - topFrame.time;
    if (dtFromTop < 0.10) continue;
    if (dtFromTop > 0.70) break;

    const distToAddress = Math.hypot(
      frames[i].smoothX - addressFrame.smoothX,
      frames[i].smoothY - addressFrame.smoothY
    ) / addressFrame.torsoLen;

    const normSpeed = frames[i].speed / Math.max(0.1, maxSpeed);
    const score = normSpeed * 1.6 - distToAddress * 2.4;

    if (score > bestImpactScore) {
      bestImpactScore = score;
      impactIndex = i;
    }
  }
  const impactFrame = frames[impactIndex];

  // Étape E : Finish entre 0.30s et 1.50s après l'Impact
  // Point haut des poignets après l'impact avec décélération
  let finishIndex = Math.min(impactIndex + 4, n - 1);
  let bestFinishScore = -Infinity;

  for (let i = impactIndex + 1; i < n; i++) {
    const dtFromImpact = frames[i].time - impactFrame.time;
    if (dtFromImpact < 0.28) continue;
    if (dtFromImpact > 1.55) break;

    const highHandsScore = (1 - frames[i].smoothY) * 2.5;
    const settleScore = 1 / (0.25 + frames[i].speed);
    const score = highHandsScore + settleScore * 0.35;

    if (score > bestFinishScore) {
      bestFinishScore = score;
      finishIndex = i;
    }
  }
  const finishFrame = frames[finishIndex];

  // Estimer la position du rond de la balle (sauf si l'utilisateur l'a déjà ajustée)
  if (!ballPosNormalized) {
    ballPosNormalized = estimateBallPosition(addressFrame.landmarks);
  }

  // Calculs des métriques biomécaniques
  const addressMetrics = computeMetrics(addressFrame.landmarks);
  const topMetrics = computeMetrics(topFrame.landmarks);
  const impactMetrics = computeMetrics(impactFrame.landmarks);
  const finishMetrics = computeMetrics(finishFrame.landmarks);

  lastKeyframes = {
    address: addressFrame,
    top: topFrame,
    impact: impactFrame,
    finish: finishFrame
  };

  // Dessiner les 4 images clés avec squelette + rond de la balle
  const [imgAddress, imgTop, imgImpact, imgFinish] = await renderAllKeyframes();

  if (isAnalysisCancelled) return;

  document.getElementById("metrics-address").textContent = `Buste: ${addressMetrics.spineAngle}°`;
  document.getElementById("metrics-top").textContent = `Bras av.: ${topMetrics.leadArmAngle}°`;
  document.getElementById("metrics-impact").textContent = `Buste: ${impactMetrics.spineAngle}°`;
  document.getElementById("metrics-finish").textContent = `Buste: ${finishMetrics.spineAngle}°`;

  resultsSection.classList.remove("hidden");
  statusBar.textContent = "Analyse biomécanique terminée ! Consultation du Coach Butch Harmon...";

  await askGeminiCoach(
    { address: addressMetrics, top: topMetrics, impact: impactMetrics, finish: finishMetrics },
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

// Calcul des métriques biomécaniques à partir des points MediaPipe
function computeMetrics(lm) {
  const midHipX = (lm[23].x + lm[24].x) / 2;
  const midHipY = (lm[23].y + lm[24].y) / 2;
  const midShoulderX = (lm[11].x + lm[12].x) / 2;
  const midShoulderY = (lm[11].y + lm[12].y) / 2;

  const dx = midShoulderX - midHipX;
  const dy = midHipY - midShoulderY;
  const spineAngle = Math.round(Math.abs(Math.atan2(dx, dy) * (180 / Math.PI)));

  const isRightHanded = handednessSelect.value === "right";
  const shoulder = isRightHanded ? lm[11] : lm[12];
  const elbow = isRightHanded ? lm[13] : lm[14];
  const wrist = isRightHanded ? lm[15] : lm[16];
  const leadArmAngle = calculateJointAngle(shoulder, elbow, wrist);

  return { spineAngle, leadArmAngle };
}

// Dessiner le rond de la balle sur un canvas
function drawBallCircle(ctx, width, height) {
  if (!ballPosNormalized) return;
  const bx = ballPosNormalized.x * width;
  const by = ballPosNormalized.y * height;
  const ballRadius = Math.max(5, Math.round(width / 55));
  const ringRadius = ballRadius * 2.1;

  // Anneau extérieur vert émeraude
  ctx.save();
  ctx.beginPath();
  ctx.arc(bx, by, ringRadius, 0, 2 * Math.PI);
  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = Math.max(2, Math.round(width / 160));
  ctx.stroke();

  // Rond blanc de la balle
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

  // Tracer les segments du squelette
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

  // Tracer les articulations principales
  const keyJoints = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
  ctx.fillStyle = "#facc15";
  for (const idx of keyJoints) {
    if (lm[idx]) {
      ctx.beginPath();
      ctx.arc(lm[idx].x * width, lm[idx].y * height, pointRadius, 0, 2 * Math.PI);
      ctx.fill();
    }
  }

  // Dessiner le rond pour la balle
  drawBallCircle(ctx, width, height);

  return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
}

// 7. Appel à l'API Google Gemini avec les 4 images
async function askGeminiCoach(metrics, base64Images) {
  const apiKey = localStorage.getItem("gemini_api_key");
  if (!apiKey) {
    aiFeedback.textContent = "⚠️ Ajoute ta clé API Gemini dans les paramètres (⚙️ en haut à droite) pour recevoir l'analyse du coach.";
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
Données mesurées :
- Inclinaison du buste à l'adresse : ${metrics.address.spineAngle}°
- Inclinaison du buste à l'impact : ${metrics.impact.spineAngle}° (Différence : ${formattedDiff})
- Angle du bras avant au sommet du backswing : ${metrics.top.leadArmAngle}°
- Inclinaison du buste au finish : ${metrics.finish.spineAngle}°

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
      aiFeedback.textContent = `Butch Harmon analyse tes 4 images (modèle : ${model})...`;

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
        statusBar.textContent = "Diagnostic prêt !";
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