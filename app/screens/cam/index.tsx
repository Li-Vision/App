import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  View,
  StyleSheet,
  TouchableOpacity,
  Dimensions,
  Modal,
  Switch,
  AppState,
} from "react-native";
import { Alert } from "@/services/appAlert";
import Text from "@/components/TranslatableText";
import {
  Camera,
  useCameraDevice,
  useCameraFormat,
  useFrameProcessor,
  useCameraPermission,
} from "react-native-vision-camera";
import { Worklets } from "react-native-worklets-core";
import { useFrameWatchdog } from "@/hooks/useFrameWatchdog";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import { logEvent } from "@/services/inferenceLogger";
import { cbTrace } from "@/services/renderStats";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  gestureWS,
  ConnectionStatus,
  GestureResult,
  DetectionMode,
} from "@/services/gestureWebSocket";
import {
  detectHandLandmarks,
  HolisticDetectionResult,
  packResult,
  unpackResult,
} from "@/services/handLandmarkerPlugin";
import {
  buildPayload, makeCoverMapper, buildOverlayChannels, OverlayChannels, plausiblePose, dedupeHands, transformPoint,
  HolisticPayload,
} from "@/services/holisticFeatures";
import {
  SignerFramer, Framing, FramingStatus, framingWindow, HandVerdict, sameSignerVerdicts, keepSignerHands,
} from "@/services/signerFraming";
import LandmarkOverlay, { FACE_POINT_INDICES } from "@/components/LandmarkOverlay";
import { isHandRecent } from "@/lib/handPresence";
import { useModelStatus } from "@/hooks/useModelStatus";
import { trainingService } from "@/services/trainingService";
import speechService, { getSpeechLanguageConfig, SpeechPreferences } from "@/services/speechService";
import { useSpellingDetector } from "@/hooks/useSpellingDetector";
import SpellingPanel from "@/components/voice/SpellingPanel";
import VoiceSettingsModal from "@/components/voice/VoiceSettingsModal";
import { makeCamStyles } from "@/styles/cam.styles";
import { useTranslation } from "react-i18next";
import { useAppTheme } from "@/context/ThemeContext";

const DETECTION_MODES: { key: DetectionMode; label: string; desc: string; icon: string }[] = [
  { key: "hybrid",     label: "Híbrido",        desc: "Combina regras + ML estático + ML dinâmico",   icon: "merge-type" },
  { key: "rules",      label: "Regras Lógicas", desc: "Apenas detectores baseados em lógica (A–E)",   icon: "calculate" },
  { key: "ml",         label: "ML Estático",    desc: "Apenas modelos de gestos sem movimento",       icon: "pan-tool" },
  { key: "dynamic_ml", label: "ML Dinâmico",    desc: "Apenas modelos de gestos com movimento",       icon: "dynamic-form" },
];

export default function CameraScreen() {
  const { colors } = useAppTheme();
  const styles = useMemo(() => makeCamStyles(colors), [colors]);
  const [gesture, setGesture] = useState<string | null>(null);
  const [confidence, setConfidence] = useState<number>(0);
  // Última vez que o MediaPipe viu uma mão (ms; 0 = nunca). Respostas do servidor
  // que chegam sem mão no quadro são velhas e são ignoradas; o gesto exibido é
  // limpo quando a mão some.
  const lastHandSeenRef = useRef(0);
  const gestureClearedRef = useRef(true);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("disconnected");
  const [apiError, setApiError] = useState<string | null>(null);
  // Os três canais num único estado: eles vêm sempre do mesmo frame, e separá-los
  // custava um ciclo de render do React por canal a cada atualização.
  // `rejected` marca as mãos que não são de quem sinaliza (ver signerFraming),
  // no mesmo estado para não somar um render por frame.
  const [overlay, setOverlay] = useState<OverlayChannels & { rejected?: boolean[] }>({ hands: [], pose: [], face: [] });
  const { hands: landmarks, pose: poseLandmarks, face: faceLandmarks, rejected: rejectedHands } = overlay;
  // Motivos do último descarte registrado, para logar só quando mudam.
  const lastDropRef = useRef("");
  // Dimensões da imagem (em pé) usada na inferência — vindas do plugin
  // nativo, necessárias para alinhar o overlay ao preview com crop "cover".
  const [frameSize, setFrameSize] = useState<{ width: number; height: number } | null>(null);
  const [showLandmarks, setShowLandmarks] = useState<boolean>(true);
  // Aba inicial do modal de configurações: cada botão da barra abre o mesmo
  // modal, já na seção correspondente.
  const [settingsTab, setSettingsTab] = useState<"display" | "voice">("display");
  const [detectionMode, setDetectionMode] = useState<DetectionMode>("hybrid");
  const [showModeModal, setShowModeModal] = useState<boolean>(false);
  const [activeModelName, setActiveModelName] = useState<string | null>(null);
  const [availableModes, setAvailableModes] = useState(DETECTION_MODES);
  // Holístico: quando ON, envia mãos + corpo + rosto (schema holistic_v1).
  // Quando OFF, envia só mãos (hands_v1) — compat com modelos antigos.
  const [holisticEnabled, setHolisticEnabled] = useState<boolean>(false);
  const holisticEnabledRef = useRef(holisticEnabled);
  // Câmera traseira: quem traduz aponta o celular para quem sinaliza. Lido
  // pelo callback do frame via ref (o callback não é recriado a cada troca).
  const [cameraPosition, setCameraPosition] = useState<"front" | "back">("front");
  const cameraPositionRef = useRef(cameraPosition);
  useEffect(() => { cameraPositionRef.current = cameraPosition; }, [cameraPosition]);
  // Enquadramento de quem sinaliza (só traseira + holístico). O estado de UI
  // só muda quando o status muda ou a janela se move de verdade: o overlay já
  // faz um setState por frame e outro a cada frame dobraria os renders.
  const framerRef = useRef(new SignerFramer());
  const [framingUi, setFramingUi] = useState<{ status: FramingStatus | null; framing: Framing | null }>(
    { status: null, framing: null },
  );
  const framingUiRef = useRef(framingUi);
  const publishFraming = useCallback((status: FramingStatus | null, framing: Framing | null) => {
    const prev = framingUiRef.current;
    const moved = !prev.framing || !framing
      || Math.abs(prev.framing.cx - framing.cx) > 0.01
      || Math.abs(prev.framing.cy - framing.cy) > 0.01
      || Math.abs(prev.framing.scale - framing.scale) / prev.framing.scale > 0.03;
    if (prev.status === status && (!moved || status !== "ok")) return;
    if (prev.status !== status) logEvent("framing", { status, scale: framing ? +framing.scale.toFixed(2) : null });
    const next = { status, framing: framing ? { ...framing } : null };
    framingUiRef.current = next;
    setFramingUi(next);
  }, []);
  const { t } = useTranslation();

  // Voz / Soletração
  const [speechPrefs, setSpeechPrefs] = useState<SpeechPreferences>(speechService.getPreferences());
  const [showSpeechModal, setShowSpeechModal] = useState<boolean>(false);
  const [lastSpokenWord, setLastSpokenWord] = useState<string | null>(null);

  const handleWordComplete = useCallback((word: string) => {
    const prefs = speechService.getPreferences();
    logEvent("spell_word", { word, tts: prefs.enabled, speakGestures: prefs.speakGestures });
    setLastSpokenWord(word);
    speechService.speakWord(word);
    setTimeout(() => setLastSpokenWord((prev) => (prev === word ? null : prev)), 4000);
  }, []);

  const handleLetterCommitted = useCallback((letter: string, buffer: string[]) => {
    logEvent("spell_letter", { letter, buffer: buffer.join("") });
  }, []);

  const spellingConfig = useMemo(() => ({
    spellingIdleMs: speechPrefs.spellingIdleMs,
    letterStableMs: speechPrefs.letterStableMs,
    minConfidence: speechPrefs.minConfidence,
    enabled: speechPrefs.enabled && speechPrefs.spellingEnabled,
  }), [
    speechPrefs.spellingIdleMs,
    speechPrefs.letterStableMs,
    speechPrefs.minConfidence,
    speechPrefs.enabled,
    speechPrefs.spellingEnabled,
  ]);

  const spelling = useSpellingDetector({
    config: spellingConfig,
    onWordComplete: handleWordComplete,
    onLetterCommitted: handleLetterCommitted,
  });

  useEffect(() => { holisticEnabledRef.current = holisticEnabled; }, [holisticEnabled]);

  useEffect(() => {
    let mounted = true;
    speechService.init().then((prefs) => { if (mounted) setSpeechPrefs(prefs); });
    AsyncStorage.getItem("config_holistic_enabled").then((v) => {
      if (mounted && v === "true") setHolisticEnabled(true);
    });
    // Também editável em Configurações do app; ausente = ligado (padrão).
    AsyncStorage.getItem("config_show_landmarks").then((v) => {
      if (mounted && v === "false") setShowLandmarks(false);
    });
    AsyncStorage.getItem("config_camera_position").then((v) => {
      if (mounted && v === "back") setCameraPosition("back");
    });

    const checkRulesConfig = async () => {
      let rulesEnabled = false;
      try {
        const rulesState = await trainingService.getRulesEnabled();
        if (rulesState !== undefined) {
          rulesEnabled = rulesState;
          await AsyncStorage.setItem("config_rules_enabled", String(rulesEnabled));
        } else {
          const rulesStored = await AsyncStorage.getItem("config_rules_enabled");
          rulesEnabled = rulesStored === "true";
        }
      } catch (e) {
        console.log("Erro ao carregar rules da API no cam, usando local:", e);
        const rulesStored = await AsyncStorage.getItem("config_rules_enabled");
        rulesEnabled = rulesStored === "true";
      }

      const userRole = await AsyncStorage.getItem("userRole");
      
      // Filtra os modos baseados no papel do usuário e config global
      const filtered = DETECTION_MODES.filter(m => {
        if (m.key === "rules") {
          // Só admin vê modo rules, e só se estiver habilitado
          return userRole === "admin" && rulesEnabled;
        }
        // Híbrido, ML e Dinâmico sempre aparecem
        return true;
      });

      if (mounted) {
        setAvailableModes(filtered);
        // Se o modo atual sumiu, reseta para hybrid
        if (!filtered.find(m => m.key === detectionMode)) {
          setDetectionMode("hybrid");
        }
      }
    };
    checkRulesConfig();

    const unsubscribe = speechService.subscribe((prefs) => { if (mounted) setSpeechPrefs(prefs); });
    return () => { mounted = false; unsubscribe(); speechService.stop(); };
  }, []);

  const { status: modelStatus, errorMessage: modelError } = useModelStatus();
  const { width: screenWidth, height: screenHeight } = Dimensions.get("window");
  const frontDevice = useCameraDevice("front");
  const backDevice = useCameraDevice("back");
  // Sem câmera traseira (ou frontal) no aparelho, usa a que existir.
  const device = cameraPosition === "back" ? (backDevice ?? frontDevice) : (frontDevice ?? backDevice);
  const canSwitchCamera = !!frontDevice && !!backDevice;
  const switchCamera = useCallback(() => {
    const next = cameraPositionRef.current === "front" ? "back" : "front";
    cameraPositionRef.current = next;
    setCameraPosition(next);
    AsyncStorage.setItem("config_camera_position", next);
    logEvent("camera_switch", { position: next });
    // Pontos, gesto e enquadramento da câmera anterior não valem para a nova.
    framerRef.current.reset();
    publishFraming(null, null);
    setOverlay({ hands: [], pose: [], face: [] });
    setGesture(null);
    setConfidence(0);
  }, [publishFraming]);
  // Resolução de inferência fixada em 640x480: os três modelos redimensionam
  // internamente para ~192-256px, então um buffer maior só encarece a cópia e
  // a rotação feitas a cada frame no plugin nativo.
  const format = useCameraFormat(device, [
    { videoResolution: { width: 640, height: 480 } },
    { fps: 30 },
  ]);
  const { hasPermission, requestPermission } = useCameraPermission();

  useEffect(() => { if (!hasPermission) requestPermission(); }, [hasPermission]);

  const handleGesture = useCallback((result: GestureResult) => {
    if (result.error) {
      console.log("[API Error]:", result.error);
      setApiError(result.error);
      setTimeout(() => setApiError(null), 3000);
    } else {
      setApiError(null);
    }

    // Resposta atrasada de uma mão que já saiu do quadro: não exibe nem fala.
    if (result.gesture && isHandRecent(lastHandSeenRef.current, Date.now())) {
      gestureClearedRef.current = false;
      setGesture(result.gesture);
      setConfidence(result.confidence);

      const prefs = speechService.getPreferences();
      const conf = result.confidence ?? 0;
      const label = result.gesture;

      // Alimenta o detector de soletração (filtro interno para letras)
      spelling.onDetection(label, conf);

      // Coexistência: se soletração está ON e é letra, não fala individual.
      const looksLikeLetter =
        typeof label === "string" &&
        label.trim().length === 1 &&
        /^[A-Za-zÀ-ÿ]$/.test(label.trim());

      const shouldSpeakIndividual =
        prefs.enabled &&
        prefs.speakGestures &&
        !(prefs.spellingEnabled && looksLikeLetter);

      if (shouldSpeakIndividual) speechService.speakGesture(label);
    } else if (result.gesture === null && !result.error && !gestureClearedRef.current) {
      // O servidor esqueceu o gesto: tira da tela mesmo com a mão no quadro.
      // Respostas de controle não trazem `gesture`, então não apagam nada.
      gestureClearedRef.current = true;
      setGesture(null);
      setConfidence(0);
    }

    if (result.mode) setDetectionMode(result.mode as DetectionMode);
  }, [spelling]);

  const handleStatusChange = useCallback(
    (status: ConnectionStatus, message?: string) => {
      setConnectionStatus(status);
      if (status === "failed") {
        Alert.alert(
          t('cam.connection_error'),
          `${t('cam.api_fail')}\n${message ?? ""}`,
          [{ text: "OK" }]
        );
      }
    }, []
  );

  // Ref para manter referência estável do handleGesture/handleStatusChange
  const handleGestureRef = useRef(handleGesture);
  handleGestureRef.current = handleGesture;
  const handleStatusChangeRef = useRef(handleStatusChange);
  handleStatusChangeRef.current = handleStatusChange;

  // Conecta/reconecta o WS toda vez que a tela ganha foco
  // Isso garante que ao voltar de 'select-model', o modelo mais recente é usado
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;

      const activateAndConnect = async () => {
        const activeId = await AsyncStorage.getItem("activeModelId");
        const modelName = await AsyncStorage.getItem("activeModelName");
        let finalModelName = modelName;
        if (modelName) setActiveModelName(modelName);

        if (!activeId) {
          // Nenhum modelo selecionado — tenta auto-ativar o melhor
          try {
            const res = await trainingService.listModels();
            if (res.models && res.models.length > 0) {
              const best = res.models.sort((a: any, b: any) => (b.accuracy ?? 0) - (a.accuracy ?? 0))[0];
              await trainingService.activateModel(best.id);
              await AsyncStorage.setItem("activeModelId", best.id);
              await AsyncStorage.setItem("activeModelName", best.name);
              finalModelName = best.name;
              if (!cancelled) setActiveModelName(best.name);
              console.log(`[AutoActivate] Modelo "${best.name}" ativado automaticamente`);
            }
          } catch (e) {
            console.log("[AutoActivate] Falha na ativação automática:", e);
          }
        } else {
          // Modelo já selecionado — garante que está ativado no servidor
          // (filesystem efêmero do Render pode ter perdido o arquivo)
          try {
            await trainingService.activateModel(activeId);
          } catch (e) {
            console.log("[ReActivate] Falha ao re-ativar modelo:", e);
          }
        }

        if (!cancelled) {
          let rulesEnabled = false;
          try {
            const rulesState = await trainingService.getRulesEnabled();
            if (rulesState !== undefined) {
              rulesEnabled = rulesState;
              await AsyncStorage.setItem("config_rules_enabled", String(rulesEnabled));
            } else {
              const rulesStored = await AsyncStorage.getItem("config_rules_enabled");
              rulesEnabled = rulesStored === "true";
            }
          } catch (e) {
            const rulesStored = await AsyncStorage.getItem("config_rules_enabled");
            rulesEnabled = rulesStored === "true";
          }

          gestureWS.connect(
            (result) => handleGestureRef.current(result),
            (status, msg) => handleStatusChangeRef.current(status, msg),
            detectionMode,
            finalModelName,
            rulesEnabled
          );
        }
      };

      activateAndConnect();
      logEvent("cam_focus");

      return () => {
        logEvent("cam_blur");
        cancelled = true;
        gestureWS.disconnect();
      };
    }, [])  // Sem dependência em detectionMode: troca de modo é feita in-session via sendAction
  );

  const changeMode = (mode: DetectionMode) => {
    setShowModeModal(false);
    // Apenas envia a ação para o servidor trocar o modo na sessão existente.
    // NÃO altere o state detectionMode aqui — isso acionaria o useFocusEffect
    // que desconecta e reconecta o WS, criando uma condição de corrida
    // onde a ação é enviada na conexão antiga que morre em seguida.
    // O state será atualizado pelo callback handleGesture quando o servidor
    // confirmar o novo modo na próxima resposta (result.mode).
    gestureWS.sendAction({ action: "set_mode", mode });
  };

  // Última vez que um payload foi enviado ao servidor (ms). O overlay atualiza
  // mais rápido que isso; ver comentário no envio abaixo.
  const lastSentRef = useRef(0);

  // A câmera só roda com esta tela em foco e o app em primeiro plano. Antes era
  // `isActive={true}` fixo: uma instância empilhada por baixo (toque duplo no
  // botão da home) continuava com a câmera ligada e as duas disputavam o mesmo
  // dispositivo — cada uma parava a outra, o watchdog de cada uma recriava a
  // câmera e a tela ficava piscando/preta a cada poucos segundos.
  const isFocused = useIsFocused();
  const [appActive, setAppActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => setAppActive(state === "active"));
    return () => sub.remove();
  }, []);
  const cameraActive = isFocused && appActive;

  // Contadores escritos de DENTRO do worklet e lidos pelo watchdog para o log
  // de diagnóstico: quando a última inferência nativa começou/terminou e o
  // quanto durou. Inferência "iniciada e nunca terminada" = nativo travado.
  const diagRef = useRef<{
    start: { value: number };
    done: { value: number };
    lastInfer: { value: number };
    maxInfer: { value: number };
    frames: { value: number };
  } | null>(null);
  if (diagRef.current === null) {
    diagRef.current = {
      start: Worklets.createSharedValue(0),
      done: Worklets.createSharedValue(0),
      lastInfer: Worklets.createSharedValue(0),
      maxInfer: Worklets.createSharedValue(0),
      frames: Worklets.createSharedValue(0),
    };
  }
  const diag = diagRef.current;
  // Desestruturado de propósito: o worklet captura cada shared value direto
  // (mesmo padrão de frameCount/holisticShared), não um objeto que os contém.
  const { start: dStart, done: dDone, lastInfer: dLastInfer, maxInfer: dMaxInfer, frames: dFrames } = diag;
  const lastWorkletFrames = useRef(0);
  // [DIAG travamento] Contadores do que acontece DEPOIS de o frame chegar ao JS:
  // o log de 14/11 mostrou frames chegando com o overlay sem redesenhar e sem
  // envio ao servidor. Estes números dizem em qual etapa o fluxo para.
  const cbStats = useRef({ ovSets: 0, sendTry: 0, sendOk: 0, wsDown: 0, cbErrs: 0, commits: 0, dropFrames: 0 });
  // Identidade desta instância da tela e do render atual: o rastro em cbTrace
  // diz qual instância/render criou o closure que está de fato sendo chamado.
  const instId = useRef(Math.random().toString(36).slice(2, 7)).current;
  const renderGen = useRef(0);
  renderGen.current += 1;
  const closureGen = renderGen.current;
  useEffect(() => {
    logEvent("cam_mount", { inst: instId });
    return () => { logEvent("cam_unmount", { inst: instId }); };
  }, [instId]);
  const cbLastError = useRef("");
  useEffect(() => { cbStats.current.commits += 1; }); // um por commit do React desta tela

  const { cameraKey, beat } = useFrameWatchdog({
    enabled: modelStatus === "ready" && cameraActive,
    probe: () => {
      const now = Date.now();
      const frames = diag.frames.value;
      const out = {
        wFrames: frames - lastWorkletFrames.current, // frames que o worklet processou no intervalo
        wStartedAgoMs: diag.start.value ? now - diag.start.value : -1,
        wDoneAgoMs: diag.done.value ? now - diag.done.value : -1,
        inferMs: Math.round(diag.lastInfer.value),
        inferMaxMs: Math.round(diag.maxInfer.value),
      };
      lastWorkletFrames.current = frames;
      diag.maxInfer.value = 0;
      Object.assign(out, cbStats.current, { camGen: renderGen.current });
      (out as any).camInst = instId;
      cbStats.current = { ovSets: 0, sendTry: 0, sendOk: 0, wsDown: 0, cbErrs: 0, commits: 0, dropFrames: 0 };
      return out;
    },
  });

  const onLandmarksDetected = Worklets.createRunOnJS((packed: string, frameTs?: number) => {
    // Chega como string e vira objeto comum aqui — ver packResult.
    const result: HolisticDetectionResult = unpackResult(packed);
    cbTrace.calls += 1;
    cbTrace.stage = 0;
    cbTrace.inst = instId;
    cbTrace.gen = closureGen;
    // [DIAG travamento] o log de 15/11 00:05 mostrou a execução parando DENTRO
    // de beat(), sem erro visível: aqui o erro é capturado e registrado, e o
    // resto do callback (overlay + envio) segue rodando.
    try {
      beat(result, frameTs);
    } catch (e: any) {
      cbTrace.beatErrs += 1;
      const message = `beat: ${e?.message || String(e)}`;
      if (message !== cbLastError.current) {
        cbLastError.current = message;
        let keys = "?";
        try { keys = Object.keys(result as any).join(","); } catch (k: any) { keys = `keys falhou: ${k?.message || k}`; }
        logEvent("cb_error", {
          message,
          stack: String(e?.stack ?? "").slice(0, 600),
          beatStage: cbTrace.beat,
          resultType: typeof result,
          resultKeys: keys,
          frameTsType: typeof frameTs,
        });
      }
    }
    cbTrace.stage = 1;
    try { // [DIAG travamento] captura o que hoje falharia em silêncio
    const hands = result?.hands ?? [];
    const imgW = result?.imageWidth;
    const imgH = result?.imageHeight;
    if (imgW && imgH) {
      setFrameSize((prev) =>
        prev && prev.width === imgW && prev.height === imgH ? prev : { width: imgW, height: imgH },
      );
    }

    // O overlay acompanha a câmera o mais rápido possível, mas o servidor não
    // precisa da mesma taxa. O intervalo de 50ms é o MESMO da coleta dinâmica
    // (collect-dynamic): a janela de 15 frames precisa cobrir o mesmo tempo no
    // treino e na inferência, senão o gesto chega ao modelo em câmera lenta.
    const agora = Date.now();
    const aspect = imgW && imgH ? imgW / imgH : 0.75;

    // Holístico ligado: enquadra quem sinaliza nas duas câmeras (ver
    // signerFraming). Sem holístico não há pose e o caminho é o de antes.
    const framingOn = holisticEnabledRef.current;
    const isBack = cameraPositionRef.current === "back";
    let framingStatus: FramingStatus | null = null;
    const pose = framingOn ? plausiblePose(result) : [];
    if (framingOn) {
      framingStatus = framerRef.current.observe(pose, aspect, agora);
      publishFraming(framingStatus, framerRef.current.current);
    } else if (framingUiRef.current.status !== null) {
      publishFraming(null, null);
    }

    // Quais mãos são de quem sinaliza (a de alguém atrás aparece menor). Mesma
    // ordem e mesmo espaço espelhado de buildPayload. Na frontal, se o
    // enquadramento recusar todas, vale só o teste de tamanho entre as mãos:
    // o enquadramento não pode parar o reconhecimento que já funcionava.
    cbTrace.stage = 2;
    const mirroredHands = dedupeHands(hands).map((h) => h.map(transformPoint));
    let verdicts: HandVerdict[] = framerRef.current.verdicts(mirroredHands, pose, framingStatus, aspect);
    if (!isBack && !verdicts.includes("signer")) verdicts = sameSignerVerdicts(mirroredHands, aspect);
    const rejected = verdicts.map((v) => v !== "signer");
    if (rejected.some(Boolean)) {
      cbStats.current.dropFrames += 1;
      const reasons = verdicts.filter((v) => v !== "signer").join(",");
      if (reasons !== lastDropRef.current) {
        lastDropRef.current = reasons;
        logEvent("hand_dropped", { reasons, hands: verdicts.length, camera: cameraPositionRef.current });
      }
    } else {
      lastDropRef.current = "";
    }

    // Mãos, pose e rosto são canais independentes no plugin nativo — a
    // ausência de uma mão no frame não deve zerar pose/rosto já detectados.
    // Um único setState por frame: quatro chamadas separadas disparavam quatro
    // ciclos de render do React a cada atualização do overlay.
    const channels = buildOverlayChannels(
      result, holisticEnabledRef.current, FACE_POINT_INDICES, cameraPositionRef.current === "front",
    );
    cbTrace.stage = 3;
    setOverlay({ ...channels, rejected });
    cbTrace.stage = 4;
    cbStats.current.ovSets += 1;

    if (hands.length > 0) {
      lastHandSeenRef.current = agora;
    } else if (!gestureClearedRef.current && !isHandRecent(lastHandSeenRef.current, agora)) {
      // Mão fora do quadro: tira o rótulo da tela (um setState só, não por frame).
      gestureClearedRef.current = true;
      setGesture(null);
      setConfidence(0);
    }

    if (!gestureWS.isConnected()) cbStats.current.wsDown += 1;
    if (gestureWS.isConnected() && agora - lastSentRef.current >= 50) {
      const schema = holisticEnabledRef.current ? "holistic_v1" : "hands_v1";
      let payload: HolisticPayload | null = buildPayload(result, schema);
      let framed = false;
      if (payload && framingOn && framingStatus && !Array.isArray(payload)) {
        const out = framerRef.current.frame(payload, framingStatus);
        framed = out !== null;
        // Traseira: sem pessoa, longe demais ou sem mão de quem sinaliza, não
        // envia (de longe, sem normalizar, o gesto sai da escala do treino).
        // Frontal: nesses casos envia como antes. Na selfie os ombros saem do
        // quadro com frequência e o enquadramento não pode parar o
        // reconhecimento que já funcionava.
        payload = out ?? (isBack ? null : payload);
      }
      // Sem enquadramento, ainda tira a mão de quem está bem mais longe (os
      // mesmos vereditos do overlay). Enquadrado, frame() já escolheu as mãos.
      if (payload && !framed) payload = keepSignerHands(payload, rejected);
      // Com limite de frames em voo: se o servidor atrasa, descarta em vez de
      // enfileirar. Só avança o relógio de envio quando o frame saiu.
      if (payload) cbStats.current.sendTry += 1;
      if (payload && gestureWS.sendHolisticLimited(payload)) {
        lastSentRef.current = agora;
        cbStats.current.sendOk += 1;
      }
    }
    cbTrace.stage = 5;
    } catch (e: any) {
      cbStats.current.cbErrs += 1;
      const message = e?.message || String(e);
      if (message !== cbLastError.current) {
        cbLastError.current = message;
        logEvent("cb_error", { message, stack: String(e?.stack ?? "").slice(0, 600) });
      }
    }
  });

  const sendLogToJS = Worklets.createRunOnJS((msg: string) => { console.log("[Edge MediaPipe]:", msg); });
  const onPluginError = Worklets.createRunOnJS((error: string) => { console.error("[Edge ERRO]:", error); });

  // O shared value PRECISA sobreviver aos re-renders: `overlay` muda a cada
  // frame, então o componente re-renderiza continuamente e um valor criado
  // solto no corpo do componente seria recriado junto (o sintoma era
  // `frameCount` travado em 1 no log, mesmo após centenas de frames).
  const frameCountRef = useRef<{ value: number } | null>(null);
  if (frameCountRef.current === null) frameCountRef.current = Worklets.createSharedValue(0);
  const frameCount = frameCountRef.current;

  // Espelha o toggle "Holístico" para dentro do worklet. Um ref comum de JS
  // não atravessa a fronteira do worklet, daí o shared value — é ele que faz
  // o toggle PULAR a inferência de pose/rosto no nativo, em vez de só
  // descartar o resultado depois de pago o custo.
  const holisticSharedRef = useRef<{ value: boolean } | null>(null);
  if (holisticSharedRef.current === null) holisticSharedRef.current = Worklets.createSharedValue(false);
  const holisticShared = holisticSharedRef.current;
  useEffect(() => { holisticShared.value = holisticEnabled; }, [holisticEnabled, holisticShared]);

  const frameProcessor = useFrameProcessor((frame) => {
    "worklet";
    // Sem throttle nem guarda de reentrância aqui, de propósito: o descarte de
    // frames é feito na ORIGEM pelo CameraX, via STRATEGY_KEEP_ONLY_LATEST
    // (ver o patch em CameraSession+Configuration.kt). Como a análise é
    // síncrona neste worklet, o CameraX simplesmente não entrega um novo frame
    // enquanto este não retorna — e, quando retorna, entrega o MAIS RECENTE,
    // descartando os intermediários.
    //
    // Repetir o descarte aqui era contraproducente: segurar o worklet até o
    // React terminar de desenhar tornava o consumo mais lento que a produção
    // e só atrasava mais o frame seguinte, sem reduzir fila nenhuma.
    frameCount.value += 1;
    dFrames.value += 1;
    const shouldLog = frameCount.value % 30 === 1;
    // Lido fora do try e antes do detect, como width/height: vai para o
    // watchdog checar se o timestamp do frame anda para trás.
    const frameTs = frame.timestamp;

    try {
      // width/height lidos antes do detect: acessar props do frame dentro dos
      // argumentos de um runOnJS as avalia fora do ciclo de vida do frame.
      const frameWidth = frame.width;
      const frameHeight = frame.height;
      const t0 = performance.now();
      dStart.value = Date.now();
      // Com o holístico desligado, pose e rosto nem são inferidos: o custo
      // desses dois modelos some do frame, em vez de ser pago e descartado.
      const holistic = holisticShared.value;
      const result = detectHandLandmarks(frame, { pose: holistic, face: holistic });
      // Custo real da inferência dos 3 modelos, medido no dispositivo. É ele
      // que define o teto de fps do overlay — se ficar perto do intervalo entre
      // frames, o gargalo é o modelo, não o desenho.
      const inferMs = performance.now() - t0;
      dDone.value = Date.now();
      dLastInfer.value = inferMs;
      if (inferMs > dMaxInfer.value) dMaxInfer.value = inferMs;
      if (shouldLog) {
        if (result) {
          const handsLen = result.hands ? result.hands.length : 0;
          const errorMsg = (result as any).error;
          // Canais e dimensões da imagem de inferência entram no log: é por
          // eles que se confere, sem depurador, se a rotação e o mapeamento do
          // overlay estão certos (imagem em pé ⇒ imgH > imgW em retrato).
          const imgW = result.imageWidth ?? 0;
          const imgH = result.imageHeight ?? 0;
          const poseLen = result.pose ? result.pose.length : 0;
          const faceLen = result.face ? result.face.length : 0;
          const poseErr = result.poseError;
          const faceErr = result.faceError;
          // Delegate por canal: o fallback GPU→CPU é silencioso, então sem
          // isto não dá para saber se a aceleração pegou neste aparelho.
          const dg = result.delegates;
          const dgStr = dg
            ? Object.keys(dg).map((k) => `${k.replace("Landmarker", "")}=${dg[k]}`).join(",")
            : "?";
          sendLogToJS(
            `Frame #${frameCount.value}: buf ${frameWidth}x${frameHeight} | img ${imgW}x${imgH} | ` +
            `delegate ${dgStr} | ` +
            `infer ${inferMs.toFixed(0)}ms (~${(1000 / Math.max(inferMs, 1)).toFixed(0)}fps máx) → ` +
            `${handsLen} mão(s), pose ${poseLen}, face ${faceLen}` +
            (errorMsg ? ` | ERRO: ${errorMsg}` : "") +
            (poseErr ? ` | POSE_ERR: ${poseErr}` : "") +
            (faceErr ? ` | FACE_ERR: ${faceErr}` : "")
          );
        } else {
          sendLogToJS(`Frame #${frameCount.value}: plugin retornou null`);
        }
      }
      onLandmarksDetected(packResult(result), frameTs);
    } catch (e: any) {
      dDone.value = Date.now();
      if (shouldLog) onPluginError(`Frame: ${e?.message || String(e)}`);
      onLandmarksDetected(packResult(null, e?.message || String(e)), frameTs);
    }
  }, [frameCount, holisticShared, dStart, dDone, dLastInfer, dMaxInfer, dFrames]);

  const statusConfig = {
    color: connectionStatus === "connected" ? "#4caf50"
         : connectionStatus === "reconnecting" ? "#ff9800" : "#f44336",
    label: connectionStatus,
  };

  const currentModeConfig = DETECTION_MODES.find(m => m.key === detectionMode);
  const HEADER_HEIGHT = 90;
  const CAM_WIDTH = screenWidth - 32;
  const CAM_HEIGHT = screenHeight - HEADER_HEIGHT - 32;
  const cover = useMemo(
    () => makeCoverMapper(frameSize, CAM_WIDTH, CAM_HEIGHT),
    [frameSize, CAM_WIDTH, CAM_HEIGHT],
  );

  const toggleSpeech = async () => { await speechService.toggleEnabled(); };
  const toggleSpeakGestures = async () => { await speechService.toggleSpeakGestures(); };
  const toggleSpellingEnabled = async () => {
    const wasEnabled = speechPrefs.spellingEnabled;
    await speechService.toggleSpellingEnabled();
    if (wasEnabled) spelling.clear();
  };
  const adjustIdle = (d: number) => {
    const next = Math.min(5000, Math.max(1000, speechPrefs.spellingIdleMs + d));
    speechService.setPreferences({ spellingIdleMs: next });
  };
  const adjustStable = (d: number) => {
    const next = Math.min(1500, Math.max(200, speechPrefs.letterStableMs + d));
    speechService.setPreferences({ letterStableMs: next });
  };
  const adjustConfidence = (d: number) => {
    const next = Math.min(0.95, Math.max(0.3, +(speechPrefs.minConfidence + d).toFixed(2)));
    speechService.setPreferences({ minConfidence: next });
  };
  const setSpeechLanguage = (language: string) => {
    speechService.setLanguage(language);
  };
  const testVoice = () => {
    speechService.speak(getSpeechLanguageConfig(speechPrefs.language).testText, { interrupt: true });
  };

  return (
    <View style={styles.container}>
      {/* HEADER */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} accessibilityLabel="Voltar">
          <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => setShowModeModal(true)}
          style={[styles.iconBtn, styles.modeBtnActive]}
          accessibilityLabel={t('cam.mode_title')}
        >
          <MaterialIcons name={(currentModeConfig?.icon as any) || "memory"} size={18} color="#00e5ff" />
          <Text style={styles.modeBtnText} numberOfLines={1} ellipsizeMode="tail">
            {currentModeConfig ? t(`cam.mode_${currentModeConfig.key}`) : detectionMode}
          </Text>
        </TouchableOpacity>

        {/* Atalho: liga/desliga a voz sem abrir nada. */}
        <TouchableOpacity
          onPress={toggleSpeech}
          style={[styles.iconBtn, speechPrefs.enabled && styles.iconBtnActive]}
          accessibilityLabel="Ativar/desativar síntese de voz"
        >
          <MaterialIcons
            name={speechPrefs.enabled ? "volume-up" : "volume-off"}
            size={20}
            color={speechPrefs.enabled ? "#00e5ff" : "#888"}
          />
        </TouchableOpacity>

        {/* Um único ponto de entrada para as configurações da tela. */}
        <TouchableOpacity
          onPress={() => { setSettingsTab("display"); setShowSpeechModal(true); }}
          style={styles.iconBtn}
          accessibilityLabel="Configurações de exibição e voz"
        >
          <MaterialIcons name="tune" size={20} color="#b388ff" />
        </TouchableOpacity>

        <View style={styles.statusBadge}>
          <View style={[styles.statusDot, { backgroundColor: statusConfig.color }]} />
          <Text translatable style={[styles.statusText, { color: statusConfig.color }]}>{statusConfig.label}</Text>
        </View>
      </View>

      {/* CÂMERA + OVERLAY */}
      <View style={[styles.cameraContainer, { width: CAM_WIDTH, height: CAM_HEIGHT }]}>
        {hasPermission && device ? (
          <Camera
            key={cameraKey}
            style={StyleSheet.absoluteFill}
            device={device}
            format={format}
            isActive={cameraActive}
            pixelFormat="rgb"
            frameProcessor={modelStatus === "ready" ? frameProcessor : undefined}
            // Eventos da sessão de câmera: um erro de dispositivo ou uma sessão
            // que parou sozinha explicaria landmarks parados sem erro no plugin.
            onError={(e) => logEvent("camera_error", { code: e.code, message: e.message })}
            onInitialized={() => logEvent("camera_initialized", { key: cameraKey, position: cameraPosition })}
            onStarted={() => logEvent("camera_started", { key: cameraKey })}
            onStopped={() => logEvent("camera_stopped", { key: cameraKey })}
          />
        ) : (
          <View style={styles.permissionBox}>
            <MaterialIcons name="videocam-off" size={48} color="#888" />
            <Text translatable style={styles.warn}>{t('cam.permission_waiting')}</Text>
          </View>
        )}

        {showLandmarks && (
          <LandmarkOverlay
            hands={landmarks}
            pose={poseLandmarks}
            face={faceLandmarks}
            cover={cover}
            rejectedHands={rejectedHands}
          />
        )}

        {/* Campo visual: a área equivalente ao quadro do treino em volta de
            quem sinaliza. A janela é calculada no espaço espelhado do payload;
            o preview da frontal também é espelhado, o da traseira não. */}
        {holisticEnabled && framingUi.status === "ok" && framingUi.framing && (() => {
          const w = framingWindow(framingUi.framing);
          const mirroredPreview = cameraPosition === "front";
          const left = cover.toX(mirroredPreview ? w.x0 : 1 - w.x1);
          const right = cover.toX(mirroredPreview ? w.x1 : 1 - w.x0);
          const top = cover.toY(w.y0), bottom = cover.toY(w.y1);
          return (
            <View
              pointerEvents="none"
              style={[styles.framingBox, { left, top, width: right - left, height: bottom - top }]}
            />
          );
        })()}

        {cameraPosition === "back" && hasPermission && (
          !holisticEnabled ? (
            <View style={styles.framingHint} pointerEvents="none">
              <MaterialIcons name="accessibility-new" size={14} color="#ffffff" />
              <Text translatable style={styles.framingHintText}>{t('cam.framing_needs_holistic')}</Text>
            </View>
          ) : framingUi.status === "no_person" ? (
            <View style={styles.framingHint} pointerEvents="none">
              <MaterialIcons name="person-search" size={14} color="#ffffff" />
              <Text translatable style={styles.framingHintText}>{t('cam.framing_no_person')}</Text>
            </View>
          ) : framingUi.status === "too_far" ? (
            <View style={styles.framingHint} pointerEvents="none">
              <MaterialIcons name="zoom-in" size={14} color="#ffffff" />
              <Text translatable style={styles.framingHintText}>{t('cam.framing_too_far')}</Text>
            </View>
          ) : null
        )}

        {gesture && (
          <View style={styles.gestureOverlay}>
            <Text translatable style={styles.gestureLabel}>{gesture}</Text>
            <View style={styles.confidencePill}>
              <Text translatable style={styles.confidenceText}>{(confidence * 100).toFixed(0)}%</Text>
            </View>
          </View>
        )}

        {canSwitchCamera && hasPermission && (
          <TouchableOpacity
            onPress={switchCamera}
            style={styles.cameraSwitchBtn}
            accessibilityRole="button"
            accessibilityLabel={t(cameraPosition === "front" ? 'cam.switch_to_back' : 'cam.switch_to_front')}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <MaterialIcons name="flip-camera-android" size={22} color="#ffffff" />
          </TouchableOpacity>
        )}

        {activeModelName && (
          <View style={styles.modelBadge}>
            <MaterialIcons name="psychology" size={16} color="#ffffff" />
            <Text translatable style={styles.modelBadgeText} numberOfLines={1}>{activeModelName}</Text>
          </View>
        )}

        {speechPrefs.spellingEnabled && speechPrefs.enabled && (
          <SpellingPanel
            isSpelling={spelling.isSpelling}
            buffer={spelling.buffer}
            candidate={spelling.candidate}
            lastSpokenWord={lastSpokenWord}
            letterStableMs={speechPrefs.letterStableMs}
            onFinalize={spelling.finalize}
            onClear={spelling.clear}
            onAdjustStable={adjustStable}
          />
        )}

        {modelStatus === "error" && (
          <View style={styles.modelErrorBanner}>
            <MaterialIcons name="error" size={20} color="#ff6b6b" />
            <View style={{ flex: 1 }}>
              <Text translatable style={styles.modelErrorTitle}>{t('cam.edge_unavailable')}</Text>
              <Text translatable style={styles.modelErrorDesc} numberOfLines={2}>
                {modelError || t('cam.edge_unavailable_desc')}
              </Text>
            </View>
          </View>
        )}

        {apiError && (
          <View style={styles.errorBanner}>
            <MaterialIcons name="error-outline" size={16} color="#ff6b6b" />
            <Text translatable style={styles.errorText} numberOfLines={2}>{apiError}</Text>
          </View>
        )}

        {showLandmarks && landmarks.length === 0 && hasPermission && !apiError && (
          <View style={styles.noHandBadge}>
            <MaterialIcons name="pan-tool" size={14} color="#888" />
            <Text translatable style={styles.noHandText}>{t('cam.no_hand')}</Text>
          </View>
        )}
      </View>

      {/* MODAL SELEÇÃO DE MODO */}
      <Modal transparent visible={showModeModal} animationType="fade">
        <View style={styles.modalBg}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <MaterialIcons name="memory" size={28} color="#00e5ff" />
              <Text translatable style={styles.modalTitle}>{t('cam.mode_title')}</Text>
            </View>
            <Text translatable style={styles.modalSubtitle}>
              {t('cam.mode_subtitle')}
            </Text>

            {availableModes.map((mode) => {
              const isActive = detectionMode === mode.key;
              return (
                <TouchableOpacity
                  key={mode.key}
                  style={[styles.modeOption, isActive && styles.modeOptionActive]}
                  onPress={() => changeMode(mode.key)}
                  activeOpacity={0.7}
                >
                  <View style={styles.modeOptionLeft}>
                    <MaterialIcons
                      name={mode.icon as any}
                      size={22}
                      color={isActive ? "#00e5ff" : "#888"}
                    />
                    <View>
                      <Text style={[styles.modeLabel, isActive && styles.modeLabelActive]}>
                        {t(`cam.mode_${mode.key}`)}
                      </Text>
                      <Text style={styles.modeDesc}>{t(`cam.mode_${mode.key}_desc`)}</Text>
                    </View>
                  </View>
                  {isActive && (
                    <View style={styles.activeDotOuter}>
                      <View style={styles.activeDotInner} />
                    </View>
                  )}
                </TouchableOpacity>
              );
            })}

            <TouchableOpacity style={styles.modalCloseBtn} onPress={() => setShowModeModal(false)}>
              <Text style={styles.modalCloseBtnText}>{t('cam.close')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* MODAL DE LANDMARKS EXIBIDOS */}
      {/* MODAL ÚNICO DE CONFIGURAÇÕES (abas Exibição + Voz) */}
      <VoiceSettingsModal
        visible={showSpeechModal}
        initialTab={settingsTab}
        prefs={speechPrefs}
        showLandmarks={showLandmarks}
        onToggleShowLandmarks={(next) => {
          setShowLandmarks(next);
          AsyncStorage.setItem("config_show_landmarks", String(next));
        }}
        holisticEnabled={holisticEnabled}
        onToggleHolistic={(next) => {
          setHolisticEnabled(next);
          AsyncStorage.setItem("config_holistic_enabled", String(next));
        }}
        onClose={() => setShowSpeechModal(false)}
        onToggleEnabled={toggleSpeech}
        onToggleSpeakGestures={toggleSpeakGestures}
        onToggleSpelling={toggleSpellingEnabled}
        onAdjustIdle={adjustIdle}
        onAdjustStable={adjustStable}
        onAdjustConfidence={adjustConfidence}
        onSetLanguage={setSpeechLanguage}
        onTestVoice={testVoice}
      />
    </View>
  );
}
