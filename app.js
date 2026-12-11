import { PoseLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

// Éléments DOM
const cameraVideo = document.getElementById("camera-stream");
const playbackVideo = document.getElementById("playback-video");
const statusBar = document.getElementById("status-bar");
const btnSwitchCam = document.getElementById("btn-switch-cam");
const btnRecord = document.getElementById("btn-record");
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
let pendingVideoUrl = null;

// Contrôle d'annulation de l'analyse
let isAnalysisCancelled = false;
let currentAbortController = null;

// Initialisation
async function init() {
  apiKeyInput.value = localStorage.getItem("gemini_api_key") || "";
  handednessSelect.value = localStorage.getItem("golf_handedness") || "right";
  clubSelect.value = localStorage.getItem("golf_club") || "Fer 7";

  await initMediaPipe();
  await startCamera();
}

// 1. Charger MediaPipe Pose Landmarker sur GPU
async function initMediaPipe() {
  statusBar.textContent = "Chargement du modèle IA de posture...";
  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
  );
  poseLandmarker = await PoseLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
      delegate: "GPU"
    },
    runningMode: "VIDEO",
    numPoses: 1
  });
  statusBar.textContent = "Modèle prêt !";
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

function startRecording() {
  recordedChunks = [];
  const mimeType = MediaRecorder.isTypeSupported("video/mp4") ? "video/mp4" : "video/webm";
  mediaRecorder = new MediaRecorder(currentStream, { mimeType });

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) recordedChunks.push(e.data);
  };

  mediaRecorder.onstop = () => {
    recBadge.classList.add("hidden");
    btnRecord.disabled = false;
    const blob = new Blob(recordedChunks, { type: mimeType });
    
    if (pendingVideoUrl) {
      URL.revokeObjectURL(pendingVideoUrl);
    }
    pendingVideoUrl = URL.createObjectURL(blob);

    cameraVideo.classList.add("hidden");
    document.getElementById("framing-guide").classList.add("hidden");
    playbackVideo.classList.remove("hidden");
    playbackVideo.loop = true;
    playbackVideo.src = pendingVideoUrl;
    playbackVideo.play().catch(() => {});

    statusBar.textContent = "Capture terminée. En attente de confirmation...";
    reviewModal.classList.remove("hidden");
  };

  mediaRecorder.start();
  recBadge.classList.remove("hidden");
  statusBar.textContent = "Enregistrement en cours (6 sec)... Fais ton swing !";

  setTimeout(() => {
    if (mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  }, 6000);
}

// Actions de la fenêtre de confirmation post-capture
btnConfirmSend.addEventListener("click", () => {
  reviewModal.classList.add("hidden");
  playbackVideo.pause();
  playbackVideo.loop = false;
  if (pendingVideoUrl) {
    processVideo(pendingVideoUrl);
  }
});

btnRetryCapture.addEventListener("click", () => {
  reviewModal.classList.add("hidden");
  if (pendingVideoUrl) {
    URL.revokeObjectURL(pendingVideoUrl);
    pendingVideoUrl = null;
  }
  resetToCameraView();
  statusBar.textContent = "Prêt pour un nouvel essai.";
});

// Bouton Stopper l'analyse
btnStopAnalysis.addEventListener("click", () => {
  isAnalysisCancelled = true;
  if (currentAbortController) {
    currentAbortController.abort();
    currentAbortController = null;
  }
  resetToCameraView();
  statusBar.textContent = "🛑 Analyse interrompue.";
});

// 4. Import vidéo depuis la galerie
fileUpload.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const videoUrl = URL.createObjectURL(file);
  playbackVideo.loop = false;
  // Réinitialiser l'input pour pouvoir réimporter le même fichier si besoin
  fileUpload.value = "";
  processVideo(videoUrl);
});

// Utilitaire fiable pour déplacer la tête de lecture vidéo sur Android/iOS
function seekVideo(videoEl, timeInSeconds) {
  return new Promise((resolve) => {
    let resolved = false;
    const done = () => {
      if (!resolved) {
        resolved = true;
        videoEl.removeEventListener("seeked", done);
        resolve();
      }
    };
    videoEl.addEventListener("seeked", done);
    videoEl.currentTime = timeInSeconds;
    // Sécurité anti-blocage si le navigateur ne déclenche pas 'seeked'
    setTimeout(done, 300);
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
  btnRecord.disabled = true;
  btnSwitchCam.disabled = true;

  statusBar.textContent = "Chargement de la vidéo...";
  cameraVideo.classList.add("hidden");
  document.getElementById("framing-guide").classList.add("hidden");
  playbackVideo.classList.remove("hidden");

  playbackVideo.src = videoUrl;
  playbackVideo.load();

  // Attendre que les données vidéo soient réellement décodées (correctif mobile)
  await new Promise((resolve) => {
    if (playbackVideo.readyState >= 2) {
      resolve();
    } else {
      playbackVideo.onloadeddata = () => resolve();
      setTimeout(resolve, 2000);
    }
  });

  // Amorçage rapide lecture/pause pour débloquer le décodage matériel sur Android
  try {
    await playbackVideo.play();
    playbackVideo.pause();
  } catch (e) {
    // Ignorer si l'autoplay est bloqué, le seek fonctionnera quand même
  }

  const duration = playbackVideo.duration;
  if (!duration || isNaN(duration) || duration === Infinity) {
    statusBar.textContent = "Impossible de lire la durée de cette vidéo.";
    resetToCameraView();
    return;
  }

  const step = 0.05; // Analyse toutes les 50 ms
  const framesData = [];

  for (let time = 0; time < duration; time += step) {
    if (isAnalysisCancelled) return;

    const progress = Math.min(100, Math.round((time / duration) * 100));
    statusBar.textContent = `Analyse biomécanique en cours... (${progress}%)`;

    await seekVideo(playbackVideo, time);
    if (isAnalysisCancelled) return;

    const startTimeMs = performance.now();
    const result = poseLandmarker.detectForVideo(playbackVideo, startTimeMs);

    if (result.landmarks && result.landmarks.length > 0) {
      const lm = result.landmarks[0];
      const wristY = (lm[15].y + lm[16].y) / 2;
      framesData.push({ time, landmarks: lm, wristY });
    }
  }

  if (isAnalysisCancelled) return;

  if (framesData.length < 8) {
    statusBar.textContent = "Aucun golfeur détecté clairement. Vérifie le cadrage.";
    resetToCameraView();
    return;
  }

  await analyzeSwingPhases(framesData);
}

// 6. Découpage des phases du swing et calculs d'angles
async function analyzeSwingPhases(framesData) {
  if (isAnalysisCancelled) return;

  const addressFrame = framesData[Math.min(4, framesData.length - 1)];

  let topIndex = 0;
  let minWristY = 1.0;
  for (let i = 0; i < framesData.length; i++) {
    if (framesData[i].wristY < minWristY) {
      minWristY = framesData[i].wristY;
      topIndex = i;
    }
  }
  const topFrame = framesData[topIndex];

  let impactIndex = topIndex;
  let maxWristY = 0.0;
  for (let i = topIndex; i < framesData.length; i++) {
    if (framesData[i].wristY > maxWristY) {
      maxWristY = framesData[i].wristY;
      impactIndex = i;
    }
  }
  const impactFrame = framesData[impactIndex];

  const addressMetrics = computeMetrics(addressFrame.landmarks);
  const topMetrics = computeMetrics(topFrame.landmarks);
  const impactMetrics = computeMetrics(impactFrame.landmarks);

  const imgAddress = await drawKeyframe(addressFrame, "canvas-address");
  const imgTop = await drawKeyframe(topFrame, "canvas-top");
  const imgImpact = await drawKeyframe(impactFrame, "canvas-impact");

  if (isAnalysisCancelled) return;

  document.getElementById("metrics-address").textContent = `Buste: ${addressMetrics.spineAngle}°`;
  document.getElementById("metrics-top").textContent = `Bras av.: ${topMetrics.leadArmAngle}°`;
  document.getElementById("metrics-impact").textContent = `Buste: ${impactMetrics.spineAngle}°`;

  resultsSection.classList.remove("hidden");
  statusBar.textContent = "Analyse terminée ! Consultation du Coach IA...";

  await askGeminiCoach(
    { address: addressMetrics, top: topMetrics, impact: impactMetrics },
    [imgAddress, imgTop, imgImpact]
  );

  if (!isAnalysisCancelled) {
    btnStopAnalysis.classList.add("hidden");
    btnRecord.disabled = false;
    btnSwitchCam.disabled = false;
  }
}

function computeMetrics(lm) {
  const isRightHanded = handednessSelect.value === "right";

  const midShoulder = { x: (lm[11].x + lm[12].x) / 2, y: (lm[11].y + lm[12].y) / 2 };
  const midHip = { x: (lm[23].x + lm[24].x) / 2, y: (lm[23].y + lm[24].y) / 2 };

  const dx = Math.abs(midShoulder.x - midHip.x);
  const dy = Math.abs(midHip.y - midShoulder.y);
  const spineAngle = Math.round((Math.atan2(dx, dy) * 180) / Math.PI);

  const shoulder = isRightHanded ? lm[11] : lm[12];
  const elbow = isRightHanded ? lm[13] : lm[14];
  const wrist = isRightHanded ? lm[15] : lm[16];
  const leadArmAngle = Math.round(calculateAngle(shoulder, elbow, wrist));

  return { spineAngle, leadArmAngle };
}

function calculateAngle(a, b, c) {
  const radians = Math.atan2(c.y - b.y, c.x - b.x) - Math.atan2(a.y - b.y, a.x - b.x);
  let angle = Math.abs((radians * 180.0) / Math.PI);
  if (angle > 180.0) angle = 360 - angle;
  return angle;
}

async function drawKeyframe(frameData, canvasId) {
  await seekVideo(playbackVideo, frameData.time);

  const canvas = document.getElementById(canvasId);
  const ctx = canvas.getContext("2d");
  canvas.width = playbackVideo.videoWidth || 720;
  canvas.height = playbackVideo.videoHeight || 1280;

  ctx.drawImage(playbackVideo, 0, 0, canvas.width, canvas.height);

  const lm = frameData.landmarks;
  const connections = [
    [11, 12], [11, 23], [12, 24], [23, 24],
    [11, 13], [13, 15],
    [12, 14], [14, 16],
    [23, 25], [25, 27],
    [24, 26], [26, 28]
  ];

  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = Math.max(4, canvas.width * 0.008);

  connections.forEach(([i, j]) => {
    ctx.beginPath();
    ctx.moveTo(lm[i].x * canvas.width, lm[i].y * canvas.height);
    ctx.lineTo(lm[j].x * canvas.width, lm[j].y * canvas.height);
    ctx.stroke();
  });

  return canvas.toDataURL("image/jpeg", 0.75).split(",")[1];
}

// 7. Appel à l'API Google Gemini avec bascule automatique en cas de surcharge (503)
async function askGeminiCoach(metrics, base64Images) {
  const apiKey = localStorage.getItem("gemini_api_key");
  if (!apiKey) {
    aiFeedback.textContent = "⚠️ Ajoute ta clé API Gemini dans les paramètres (⚙️ en haut à droite) pour recevoir l'analyse du coach.";
    return;
  }

  currentAbortController = new AbortController();

  const hand = handednessSelect.value === "right" ? "Droitier" : "Gaucher";
  const club = clubSelect.value;

  const prompt = `Tu es un coach de golf professionnel.
Analyse ces 3 images clés d'un swing de golf (1: Adresse, 2: Sommet du backswing, 3: Impact) avec le squelette superposé.
Profil du joueur : ${hand}, club utilisé : ${club}.
Données mesurées :
- Inclinaison du buste à l'adresse : ${metrics.address.spineAngle}°
- Inclinaison du buste à l'impact : ${metrics.impact.spineAngle}° (Différence : ${metrics.impact.spineAngle - metrics.address.spineAngle}°)
- Angle du bras avant au sommet du backswing : ${metrics.top.leadArmAngle}°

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

  // Liste des modèles par ordre de priorité (bascule auto si l'un est saturé)
  const modelsToTry = [
    "gemini-3.5-flash-lite",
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
          { inline_data: { mime_type: "image/jpeg", data: base64Images[2] } }
        ]
      }
    ]
  });

  try {
    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i];
      aiFeedback.textContent = `Le coach analyse tes images (modèle : ${model})...`;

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

      // Si succès, on affiche et on quitte la boucle
      if (!data.error && data.candidates && data.candidates.length > 0) {
      const cleanHtml = data.candidates[0].content.parts[0].text.replace(/```html|```/g, "").trim();
      aiFeedback.innerHTML = cleanHtml;
        return;
      }

      // Si erreur de surcharge (503 / high demand) ou modèle indisponible, on tente le suivant
      const errMsg = data.error ? data.error.message : "Erreur inconnue";
      const isOverloaded =
        response.status === 503 ||
        response.status === 429 ||
        errMsg.toLowerCase().includes("high demand") ||
        errMsg.toLowerCase().includes("overloaded");

      if (isOverloaded && i < modelsToTry.length - 1) {
        aiFeedback.textContent = `${model} est saturé, bascule automatique sur ${modelsToTry[i + 1]}...`;
        await new Promise((r) => setTimeout(r, 1500)); // Pause de 1,5 sec avant retry
        continue;
      }

      // Si c'est une autre erreur (ex: clé API invalide) ou que tous les modèles ont échoué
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