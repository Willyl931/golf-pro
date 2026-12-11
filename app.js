import { PoseLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

// Éléments DOM
const cameraVideo = document.getElementById("camera-stream");
const playbackVideo = document.getElementById("playback-video");
const statusBar = document.getElementById("status-bar");
const btnSwitchCam = document.getElementById("btn-switch-cam");
const btnRecord = document.getElementById("btn-record");
const fileUpload = document.getElementById("file-upload");
const countdownOverlay = document.getElementById("countdown-overlay");
const recBadge = document.getElementById("rec-badge");
const resultsSection = document.getElementById("results-section");
const aiFeedback = document.getElementById("ai-feedback");

// Paramètres
const settingsModal = document.getElementById("settings-modal");
const apiKeyInput = document.getElementById("api-key-input");
const handednessSelect = document.getElementById("handedness-select");
const clubSelect = document.getElementById("club-select");

let currentStream = null;
let facingMode = "user"; // "user" = caméra avant par défaut, "environment" = arrière
let poseLandmarker = null;
let mediaRecorder = null;
let recordedChunks = [];

// Initialisation
async function init() {
  // Charger les paramètres sauvegardés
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

  playbackVideo.classList.add("hidden");
  cameraVideo.classList.remove("hidden");
  document.getElementById("framing-guide").classList.remove("hidden");

  // Appliquer l'effet miroir visuel UNIQUEMENT pour la caméra avant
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

// Basculer caméra avant / arrière
btnSwitchCam.addEventListener("click", () => {
  facingMode = facingMode === "user" ? "environment" : "user";
  startCamera();
});

// 3. Enregistrement avec retardateur de 5 secondes
btnRecord.addEventListener("click", () => {
  if (!currentStream) return;
  btnRecord.disabled = true;
  let seconds = 5;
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
  // Détection du format supporté (MP4 sur iOS, WebM sur Android)
  const mimeType = MediaRecorder.isTypeSupported("video/mp4") ? "video/mp4" : "video/webm";
  mediaRecorder = new MediaRecorder(currentStream, { mimeType });

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) recordedChunks.push(e.data);
  };

  mediaRecorder.onstop = () => {
    recBadge.classList.add("hidden");
    btnRecord.disabled = false;
    const blob = new Blob(recordedChunks, { type: mimeType });
    const videoUrl = URL.createObjectURL(blob);
    processVideo(videoUrl);
  };

  mediaRecorder.start();
  recBadge.classList.remove("hidden");
  statusBar.textContent = "Enregistrement en cours (6 sec)... Fais ton swing !";

  // Arrêt automatique après 6 secondes
  setTimeout(() => {
    if (mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  }, 6000);
}

// 4. Import vidéo depuis la galerie
fileUpload.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const videoUrl = URL.createObjectURL(file);
  processVideo(videoUrl);
});

// 5. Extraction du squelette image par image
async function processVideo(videoUrl) {
  statusBar.textContent = "Analyse biomécanique en cours...";
  cameraVideo.classList.add("hidden");
  document.getElementById("framing-guide").classList.add("hidden");
  playbackVideo.classList.remove("hidden");
  playbackVideo.src = videoUrl;

  await new Promise((resolve) => {
    playbackVideo.onloadedmetadata = () => resolve();
  });

  const duration = playbackVideo.duration;
  const step = 0.04; // Analyse toutes les 40 ms (~25 images/sec)
  const framesData = [];

  for (let time = 0; time < duration; time += step) {
    playbackVideo.currentTime = time;
    await new Promise((resolve) => {
      playbackVideo.onseeked = () => resolve();
    });

    const startTimeMs = performance.now();
    const result = poseLandmarker.detectForVideo(playbackVideo, startTimeMs);

    if (result.landmarks && result.landmarks.length > 0) {
      const lm = result.landmarks[0];
      // Moyenne de la hauteur Y des deux poignets (15 = gauche, 16 = droit)
      // Note : sur un écran, Y=0 est en haut, Y=1 est en bas
      const wristY = (lm[15].y + lm[16].y) / 2;
      framesData.push({ time, landmarks: lm, wristY });
    }
  }

  if (framesData.length < 10) {
    statusBar.textContent = "Aucun golfeur détecté clairement. Vérifie le cadrage.";
    return;
  }

  analyzeSwingPhases(framesData);
}

// 6. Découpage des phases du swing et calculs d'angles
async function analyzeSwingPhases(framesData) {
  // Adresse : moyenne des premières images
  const addressFrame = framesData[Math.min(5, framesData.length - 1)];

  // Sommet du Backswing (Top) : point où wristY est MINIMUM (le plus haut à l'écran)
  let topIndex = 0;
  let minWristY = 1.0;
  for (let i = 0; i < framesData.length; i++) {
    if (framesData[i].wristY < minWristY) {
      minWristY = framesData[i].wristY;
      topIndex = i;
    }
  }
  const topFrame = framesData[topIndex];

  // Impact : point où wristY redevient MAXIMUM (le plus bas) APRÈS le sommet
  let impactIndex = topIndex;
  let maxWristY = 0.0;
  for (let i = topIndex; i < framesData.length; i++) {
    if (framesData[i].wristY > maxWristY) {
      maxWristY = framesData[i].wristY;
      impactIndex = i;
    }
  }
  const impactFrame = framesData[impactIndex];

  // Calculs des angles clés
  const addressMetrics = computeMetrics(addressFrame.landmarks);
  const topMetrics = computeMetrics(topFrame.landmarks);
  const impactMetrics = computeMetrics(impactFrame.landmarks);

  // Dessiner les 3 images clés
  const imgAddress = await drawKeyframe(addressFrame, "canvas-address");
  const imgTop = await drawKeyframe(topFrame, "canvas-top");
  const imgImpact = await drawKeyframe(impactFrame, "canvas-impact");

  document.getElementById("metrics-address").textContent = `Buste: ${addressMetrics.spineAngle}°`;
  document.getElementById("metrics-top").textContent = `Bras av.: ${topMetrics.leadArmAngle}°`;
  document.getElementById("metrics-impact").textContent = `Buste: ${impactMetrics.spineAngle}°`;

  resultsSection.classList.remove("hidden");
  statusBar.textContent = "Analyse terminée ! Consultation du Coach IA...";

  // Envoyer au Coach IA Gemini
  await askGeminiCoach(
    { address: addressMetrics, top: topMetrics, impact: impactMetrics },
    [imgAddress, imgTop, imgImpact]
  );
}

// Calculs géométriques (Angles en degrés)
function computeMetrics(lm) {
  const isRightHanded = handednessSelect.value === "right";

  // Milieu des épaules (11, 12) et milieu des hanches (23, 24)
  const midShoulder = { x: (lm[11].x + lm[12].x) / 2, y: (lm[11].y + lm[12].y) / 2 };
  const midHip = { x: (lm[23].x + lm[24].x) / 2, y: (lm[23].y + lm[24].y) / 2 };

  // Inclinaison du buste par rapport à la verticale
  const dx = Math.abs(midShoulder.x - midHip.x);
  const dy = Math.abs(midHip.y - midShoulder.y);
  const spineAngle = Math.round((Math.atan2(dx, dy) * 180) / Math.PI);

  // Angle du bras avant (Épaule - Coude - Poignet)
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

// Dessiner l'image + squelette sur un canvas et retourner le JPEG base64
async function drawKeyframe(frameData, canvasId) {
  playbackVideo.currentTime = frameData.time;
  await new Promise((resolve) => {
    playbackVideo.onseeked = () => resolve();
  });

  const canvas = document.getElementById(canvasId);
  const ctx = canvas.getContext("2d");
  canvas.width = playbackVideo.videoWidth;
  canvas.height = playbackVideo.videoHeight;

  ctx.drawImage(playbackVideo, 0, 0, canvas.width, canvas.height);

  // Dessiner les segments principaux du corps
  const lm = frameData.landmarks;
  const connections = [
    [11, 12], [11, 23], [12, 24], [23, 24], // Tronc
    [11, 13], [13, 15], // Bras gauche
    [12, 14], [14, 16], // Bras droit
    [23, 25], [25, 27], // Jambe gauche
    [24, 26], [26, 28]  // Jambe droite
  ];

  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = Math.max(4, canvas.width * 0.008);

  connections.forEach(([i, j]) => {
    ctx.beginPath();
    ctx.moveTo(lm[i].x * canvas.width, lm[i].y * canvas.height);
    ctx.lineTo(lm[j].x * canvas.width, lm[j].y * canvas.height);
    ctx.stroke();
  });

  // Exporter en JPEG compressé (base64 sans en-tête)
  return canvas.toDataURL("image/jpeg", 0.75).split(",")[1];
}

// 7. Appel à l'API Google Gemini
async function askGeminiCoach(metrics, base64Images) {
  const apiKey = localStorage.getItem("gemini_api_key");
  if (!apiKey) {
    aiFeedback.textContent = "⚠️ Ajoute ta clé API Gemini dans les paramètres (⚙️ en haut à droite) pour recevoir l'analyse du coach.";
    return;
  }

  aiFeedback.textContent = "Le coach analyse tes images et tes angles...";

  const hand = handednessSelect.value === "right" ? "Droitier" : "Gaucher";
  const club = clubSelect.value;

  const prompt = `Tu es un coach de golf professionnel certifié PGA et TPI.
Analyse ces 3 images clés d'un swing de golf (1: Adresse, 2: Sommet du backswing, 3: Impact) avec le squelette biomécanique superposé.
Profil du joueur : ${hand}, club utilisé : ${club}.
Données biomécaniques mesurées :
- Inclinaison du buste à l'adresse : ${metrics.address.spineAngle}°
- Inclinaison du buste à l'impact : ${metrics.impact.spineAngle}° (Différence : ${metrics.impact.spineAngle - metrics.address.spineAngle}°)
- Angle du bras avant au sommet du backswing : ${metrics.top.leadArmAngle}°

Consignes strictes de réponse :
1. Identifie uniquement les 2 défauts posturaux ou dynamiques les plus prioritaires visibles sur les images et les chiffres.
2. Explique brièvement leur impact concret sur la trajectoire de balle (slice, hook, top, gratte).
3. Donne 1 ou 2 exercices simples et immédiats à faire au practice pour corriger cela.
Sois direct, encourageant et concis.`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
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
        })
      }
    );

    const data = await response.json();
    if (data.error) {
      aiFeedback.textContent = "Erreur API Gemini : " + data.error.message;
    } else {
      aiFeedback.textContent = data.candidates[0].content.parts[0].text;
      statusBar.textContent = "Diagnostic prêt !";
    }
  } catch (err) {
    aiFeedback.textContent = "Erreur réseau : " + err.message;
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
