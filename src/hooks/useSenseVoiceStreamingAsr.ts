import { useCallback, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/tauri';
import {
  isAudioClientBusyError,
  isModelPreparationError,
  modelFileLabel,
} from '../lib/asrHelpers';

type AsrStatus = 'idle' | 'connecting' | 'recording' | 'stopping' | 'error';

interface SenseVoiceOptions {
  host?: string;
  port?: number;
}

interface PartialMessage {
  type: 'asr.partial';
  text?: string;
  committed_text?: string;
  live_text?: string;
}

interface FinalMessage {
  type: 'asr.speaker_final';
  text?: string;
}

interface AudioControlMessage {
  type?: string;
  message?: string;
}

interface AsrServiceStatus {
  model_ready: boolean;
  service_ready: boolean;
  download_in_progress: boolean;
  missing_files: string[];
  message?: string;
}

interface AsrDownloadProgress {
  file: string;
  downloaded: number;
  total: number;
  percent: number;
  status: string;
}

const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 800;
const CONNECTION_TIMEOUT_MS = 5000;
const CONTROL_TIMEOUT_MS = 5000;
const FINAL_RESULT_WAIT_MS = 5000;
const MICROPHONE_TIMEOUT_MS = 15000;
const AUDIO_WORKLET_TIMEOUT_MS = 8000;
const MAX_AUDIO_BUFFERED_BYTES = FRAME_SAMPLES * Float32Array.BYTES_PER_ELEMENT * 20;
const WORKLET_FLUSH_GRACE_MS = 60;
const PARTIAL_UI_INTERVAL_MS = 100;
const AUDIO_WS_RECONNECT_DELAY_MS = 250;
const AUDIO_WS_CONNECT_MAX_ATTEMPTS = 3;

const sleepMs = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

const waitForWsClosed = (ws: WebSocket | null, timeoutMs = 2500): Promise<void> =>
  new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      ws.removeEventListener('close', onClose);
      resolve();
    };
    const onClose = () => finish();
    const timer = window.setTimeout(finish, timeoutMs);
    ws.addEventListener('close', onClose);

    if (ws.readyState !== WebSocket.CLOSING) {
      try {
        ws.close();
      } catch {
        finish();
      }
    }
  });

const withTimeout = async <T,>(promise: Promise<T>, timeoutMs: number, message: string) =>
  new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });

const waitForOpen = (ws: WebSocket, timeoutMs = CONNECTION_TIMEOUT_MS) =>
  new Promise<void>((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }

    const cleanup = () => {
      window.clearTimeout(timer);
      ws.removeEventListener('open', handleOpen);
      ws.removeEventListener('error', handleError);
    };
    const handleOpen = () => {
      cleanup();
      resolve();
    };
    const handleError = () => {
      cleanup();
      reject(new Error('WebSocket connection failed'));
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('WebSocket connection timed out'));
    }, timeoutMs);

    ws.addEventListener('open', handleOpen);
    ws.addEventListener('error', handleError);
  });

const waitForAudioMessage = (ws: WebSocket, expectedType: string, timeoutMs = CONTROL_TIMEOUT_MS) =>
  new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer);
      ws.removeEventListener('message', handleMessage);
      ws.removeEventListener('close', handleClose);
      ws.removeEventListener('error', handleError);
    };

    const handleMessage = (event: MessageEvent<string>) => {
      try {
        const msg = JSON.parse(event.data) as AudioControlMessage;
        if (msg.type === 'audio.error') {
          cleanup();
          reject(new Error(msg.message || 'audio websocket error'));
          return;
        }
        if (msg.type === expectedType) {
          cleanup();
          resolve();
        }
      } catch {
        // Ignore non-JSON control frames.
      }
    };

    const handleClose = () => {
      cleanup();
      reject(new Error('audio websocket closed before ready'));
    };

    const handleError = () => {
      cleanup();
      reject(new Error('audio websocket failed'));
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error(`waiting for ${expectedType} timed out`));
    }, timeoutMs);

    ws.addEventListener('message', handleMessage);
    ws.addEventListener('close', handleClose);
    ws.addEventListener('error', handleError);
  });

const sendAudioControlAndWait = async (ws: WebSocket, payload: AudioControlMessage, expectedType: string) => {
  const waiter = waitForAudioMessage(ws, expectedType);
  ws.send(JSON.stringify(payload));
  await waiter;
};

export const useSenseVoiceStreamingAsr = (options: SenseVoiceOptions = {}) => {
  const host = options.host || '127.0.0.1';
  const port = options.port || 7999;
  const resultUrl = useMemo(() => `ws://${host}:${port}/ws`, [host, port]);
  const audioUrl = useMemo(() => `ws://${host}:${port}/audio-stream`, [host, port]);

  const [status, setStatus] = useState<AsrStatus>('idle');
  const [displayText, setDisplayText] = useState('');
  const [finalText, setFinalText] = useState('');
  const [partialText, setPartialText] = useState('');
  const [error, setError] = useState('');
  const [downloadProgress, setDownloadProgress] = useState<AsrDownloadProgress | null>(null);

  const statusRef = useRef<AsrStatus>('idle');
  const resultWsRef = useRef<WebSocket | null>(null);
  const audioWsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const captureConnectedRef = useRef(false);
  const finalTextRef = useRef('');
  const finalSerialRef = useRef(0);
  const finalWaitersRef = useRef<Array<() => void>>([]);
  const activeDisplaySessionRef = useRef(0);
  const pendingPartialTextRef = useRef('');
  const partialFlushTimerRef = useRef<number | null>(null);
  const lastPartialUiAtRef = useRef(0);
  const stopPromiseRef = useRef<Promise<void> | null>(null);
  const lifecycleIdRef = useRef(0);
  const startedRef = useRef(false);
  const audioWsAbortRef = useRef<((error: string) => void) | null>(null);
  const resultWsAbortRef = useRef<((error: string) => void) | null>(null);
  const downloadProgressRef = useRef<AsrDownloadProgress | null>(null);

  const setAsrStatus = useCallback((nextStatus: AsrStatus) => {
    statusRef.current = nextStatus;
    setStatus(nextStatus);
  }, []);

  const updateDownloadProgress = useCallback((progress: AsrDownloadProgress | null) => {
    downloadProgressRef.current = progress;
    setDownloadProgress(progress);
  }, []);

  const closeWs = (ws: WebSocket | null) => {
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // Ignore cleanup errors.
    }
  };

  // Pause audio capture but keep AudioContext alive for fast restart.
  // Stops the media stream (mic indicator off) and disconnects nodes,
  // but does NOT close the AudioContext or unload the worklet module.
  const pauseAudio = useCallback(async () => {
    if (workletNodeRef.current) {
      workletNodeRef.current.port.postMessage({ type: 'flush' });
      await new Promise((resolve) => window.setTimeout(resolve, WORKLET_FLUSH_GRACE_MS));
    }

    workletNodeRef.current?.port.postMessage({ type: 'set-enabled', enabled: false });
    workletNodeRef.current?.disconnect();
    sourceNodeRef.current?.disconnect();
    silentGainRef.current?.disconnect();

    workletNodeRef.current = null;
    sourceNodeRef.current = null;
    silentGainRef.current = null;
    captureConnectedRef.current = false;

    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
    // Intentionally keep audioContextRef.current alive for reuse.
  }, []);

  // Full cleanup — closes AudioContext entirely. Only used on error/exit.
  const cleanupAudio = useCallback(async () => {
    await pauseAudio();
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      await audioContextRef.current.close();
    }
    audioContextRef.current = null;
  }, [pauseAudio]);

  const cleanupConnections = useCallback(() => {
    closeWs(resultWsRef.current);
    closeWs(audioWsRef.current);
    resultWsRef.current = null;
    audioWsRef.current = null;
    finalWaitersRef.current.splice(0).forEach((resolve) => resolve());
  }, []);

  const ensureSidecarService = useCallback(async () => {
    if (!downloadProgressRef.current) {
      setDisplayText('正在检查识别服务...');
    }
    let service = await invoke<AsrServiceStatus>('ensure_asr_service');

    if (!service.model_ready) {
      setDisplayText('首次使用需要下载 SenseVoice 模型...');
      const unlisten = await listen<AsrDownloadProgress>('asr-download-progress', (event) => {
        const progress = event.payload;
        if (!progress?.file) return;
        updateDownloadProgress(progress);

        if (progress.status === 'done') {
          setDisplayText(`模型文件已下载：${modelFileLabel(progress.file)}`);
          return;
        }

        if (progress.status === 'validating') {
          setDisplayText(`正在校验模型：${modelFileLabel(progress.file)}`);
          return;
        }

        if (progress.status === 'installing') {
          setDisplayText(`正在安装模型：${modelFileLabel(progress.file)}`);
          return;
        }

        if (progress.status === 'hash_failed') {
          setDisplayText(`模型校验失败，正在重新下载：${modelFileLabel(progress.file)}`);
          return;
        }

        setDisplayText(`下载模型 ${progress.percent.toFixed(1)}%`);
      });

      try {
        await invoke<AsrServiceStatus>('download_asr_model');
      } finally {
        unlisten();
      }

      updateDownloadProgress(null);
      setDisplayText('正在启动识别服务...');
      service = await invoke<AsrServiceStatus>('ensure_asr_service');
    }

    if (!service.service_ready) {
      throw new Error(service.message || 'SenseVoice 服务未就绪');
    }

    updateDownloadProgress(null);
  }, [updateDownloadProgress]);

  const clearPendingPartial = useCallback(() => {
    if (partialFlushTimerRef.current !== null) {
      window.clearTimeout(partialFlushTimerRef.current);
      partialFlushTimerRef.current = null;
    }
    pendingPartialTextRef.current = '';
  }, []);

  const flushPendingPartial = useCallback((sessionId = activeDisplaySessionRef.current) => {
    partialFlushTimerRef.current = null;
    if (sessionId !== activeDisplaySessionRef.current) return;

    const text = pendingPartialTextRef.current;
    if (!text) return;

    pendingPartialTextRef.current = '';
    lastPartialUiAtRef.current = performance.now();
    setPartialText(text);
    setDisplayText(text);
  }, []);

  const schedulePartialDisplay = useCallback((text: string, sessionId = activeDisplaySessionRef.current) => {
    if (sessionId !== activeDisplaySessionRef.current) return;

    pendingPartialTextRef.current = text;

    const now = performance.now();
    const elapsed = now - lastPartialUiAtRef.current;
    if (elapsed >= PARTIAL_UI_INTERVAL_MS) {
      if (partialFlushTimerRef.current !== null) {
        window.clearTimeout(partialFlushTimerRef.current);
        partialFlushTimerRef.current = null;
      }
      flushPendingPartial(sessionId);
      return;
    }

    if (partialFlushTimerRef.current !== null) return;
    partialFlushTimerRef.current = window.setTimeout(
      () => flushPendingPartial(sessionId),
      PARTIAL_UI_INTERVAL_MS - elapsed,
    );
  }, [flushPendingPartial]);

  const resetText = useCallback(() => {
    activeDisplaySessionRef.current += 1;
    clearPendingPartial();
    lastPartialUiAtRef.current = 0;
    finalTextRef.current = '';
    setFinalText('');
    setPartialText('');
    setDisplayText('');
  }, [clearPendingPartial]);

  const handleResultMessage = useCallback((event: MessageEvent<string>) => {
    const sessionId = activeDisplaySessionRef.current;
    try {
      const msg = JSON.parse(event.data) as PartialMessage | FinalMessage;
      if (msg.type === 'asr.partial') {
        const text = msg.text || `${msg.committed_text || ''}${msg.live_text || ''}`;
        schedulePartialDisplay(text, sessionId);
        return;
      }

      if (msg.type === 'asr.speaker_final') {
        const text = msg.text || '';
        if (sessionId !== activeDisplaySessionRef.current) return;
        clearPendingPartial();
        finalTextRef.current = `${finalTextRef.current}${text}`;
        finalSerialRef.current += 1;
        finalWaitersRef.current.splice(0).forEach((resolve) => resolve());
        setFinalText(finalTextRef.current);
        setPartialText('');
        setDisplayText(finalTextRef.current);
      }
    } catch {
      // Ignore malformed result messages.
    }
  }, [clearPendingPartial, schedulePartialDisplay]);

  const ensureResultConnection = useCallback(async () => {
    const existing = resultWsRef.current;
    if (existing?.readyState === WebSocket.OPEN) {
      return existing;
    }

    await waitForWsClosed(existing);
    resultWsRef.current = null;

    const resultWs = new WebSocket(resultUrl);
    resultWs.addEventListener('message', handleResultMessage);
    resultWs.addEventListener('close', () => {
      if (statusRef.current === 'connecting' || statusRef.current === 'recording') {
        resultWsAbortRef.current?.('识别结果通道已断开');
      } else if (statusRef.current === 'stopping') {
        finalWaitersRef.current.splice(0).forEach((resolve) => resolve());
      }
    });
    resultWs.addEventListener('error', () => {
      if (statusRef.current === 'connecting' || statusRef.current === 'recording') {
        resultWsAbortRef.current?.('识别结果通道连接失败');
      }
    });
    resultWsRef.current = resultWs;
    await waitForOpen(resultWs);
    return resultWs;
  }, [handleResultMessage, resultUrl]);

  const ensureAudioConnection = useCallback(async () => {
    const existing = audioWsRef.current;
    if (existing?.readyState === WebSocket.OPEN) {
      return existing;
    }

    await waitForWsClosed(existing);
    audioWsRef.current = null;
    await sleepMs(AUDIO_WS_RECONNECT_DELAY_MS);

    let lastError: Error | null = null;

    for (let attempt = 0; attempt < AUDIO_WS_CONNECT_MAX_ATTEMPTS; attempt += 1) {
      const audioWs = new WebSocket(audioUrl);
      audioWs.binaryType = 'arraybuffer';

      const handleAudioWsMessage = (event: MessageEvent<string>) => {
        try {
          const msg = JSON.parse(event.data) as AudioControlMessage;
          if (msg.type === 'audio.error') {
            audioWsAbortRef.current?.(msg.message || '音频通道错误');
          }
        } catch {
          // Ignore non-JSON control frames (e.g. audio.ready / audio.started).
        }
      };
      const handleAudioWsClose = () => {
        if (statusRef.current === 'connecting' || statusRef.current === 'recording') {
          audioWsAbortRef.current?.('音频通道已断开');
        }
      };
      audioWs.addEventListener('message', handleAudioWsMessage);
      audioWs.addEventListener('close', handleAudioWsClose);
      audioWsRef.current = audioWs;

      try {
        await waitForOpen(audioWs);
        await waitForAudioMessage(audioWs, 'audio.ready');
        return audioWs;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        await waitForWsClosed(audioWs);
        audioWsRef.current = null;

        if (isAudioClientBusyError(lastError.message) && attempt + 1 < AUDIO_WS_CONNECT_MAX_ATTEMPTS) {
          await sleepMs(AUDIO_WS_RECONNECT_DELAY_MS * (attempt + 1));
          continue;
        }

        throw lastError;
      }
    }

    throw lastError ?? new Error('音频通道连接失败');
  }, [audioUrl]);

  const startCapture = useCallback(async (reportStatus?: (message: string) => void) => {
    reportStatus?.('正在等待麦克风授权...');
    const stream = await withTimeout(
      navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      }),
      MICROPHONE_TIMEOUT_MS,
      '获取麦克风权限超时，请确认系统麦克风权限和输入设备可用',
    );
    mediaStreamRef.current = stream;

    // Reuse AudioContext if still alive (fast restart after pauseAudio).
    const existingContext = audioContextRef.current;
    const audioContext = existingContext && existingContext.state !== 'closed'
      ? existingContext
      : new AudioContext();
    audioContextRef.current = audioContext;

    // In Tauri WebView2, AudioContext may start in 'suspended' state.
    // Without resume(), the worklet's process() method is never called,
    // resulting in no audio frames being sent to the sidecar.
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    if (existingContext !== audioContext) {
      reportStatus?.('正在加载音频处理模块...');
      await withTimeout(
        audioContext.audioWorklet.addModule('/sensevoice-audio-worklet.js'),
        AUDIO_WORKLET_TIMEOUT_MS,
        '加载音频处理模块超时',
      );
    }

    reportStatus?.('正在连接麦克风输入...');
    const sourceNode = audioContext.createMediaStreamSource(stream);
    const workletNode = new AudioWorkletNode(audioContext, 'sensevoice-audio-worklet', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        targetSampleRate: TARGET_SAMPLE_RATE,
        frameSamples: FRAME_SAMPLES,
        startEnabled: false,
      },
    });
    const silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event: MessageEvent<{ type?: string; samples?: ArrayBuffer }>) => {
      if (event.data?.type !== 'audio-frame' || !event.data.samples) return;
      const ws = audioWsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_AUDIO_BUFFERED_BYTES) return;
      ws.send(event.data.samples);
    };

    sourceNodeRef.current = sourceNode;
    workletNodeRef.current = workletNode;
    silentGainRef.current = silentGain;
  }, []);

  const setCaptureEnabled = useCallback((enabled: boolean) => {
    const sourceNode = sourceNodeRef.current;
    const workletNode = workletNodeRef.current;
    const silentGain = silentGainRef.current;
    const audioContext = audioContextRef.current;
    if (!sourceNode || !workletNode || !silentGain || !audioContext) return;

    // Ensure AudioContext is running — in some WebView2 versions it can
    // transition back to 'suspended' after losing focus.
    if (enabled && audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }

    workletNode.port.postMessage({ type: 'set-enabled', enabled });

    if (enabled && !captureConnectedRef.current) {
      sourceNode.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(audioContext.destination);
      captureConnectedRef.current = true;
      return;
    }

    if (!enabled && captureConnectedRef.current) {
      sourceNode.disconnect();
      workletNode.disconnect();
      silentGain.disconnect();
      captureConnectedRef.current = false;
    }
  }, []);

  const start = useCallback(async () => {
    if (
      startedRef.current ||
      statusRef.current === 'connecting' ||
      statusRef.current === 'recording'
    ) {
      return;
    }

    const lifecycleId = ++lifecycleIdRef.current;
    startedRef.current = true;
    setAsrStatus('connecting');
    setError('');
    resetText();
    setDisplayText('正在准备识别服务...');

    try {
      if (stopPromiseRef.current) {
        await stopPromiseRef.current;
        if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;
      }

      await ensureSidecarService();
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;

      setDisplayText('正在连接识别结果通道...');
      await ensureResultConnection();
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;

      setDisplayText('正在连接音频通道...');
      const audioWs = await ensureAudioConnection();
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;

      await startCapture(setDisplayText);
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) {
        await cleanupAudio();
        return;
      }

      setDisplayText('正在启动音频流...');
      await sendAudioControlAndWait(audioWs, { type: 'start' }, 'audio.started');
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) {
        if (audioWs.readyState === WebSocket.OPEN) {
          audioWs.send(JSON.stringify({ type: 'stop' }));
        }
        return;
      }

      setDisplayText('正在聆听...');
      setCaptureEnabled(true);
      setAsrStatus('recording');

      const abortSession = (errorMsg: string) => {
        if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;
        audioWsAbortRef.current = null;
        resultWsAbortRef.current = null;
        setError(errorMsg);
        setDisplayText(`识别中断：${errorMsg}`);
        setAsrStatus('error');
        startedRef.current = false;
        void (async () => {
          await cleanupAudio();
          cleanupConnections();
        })();
      };

      audioWsAbortRef.current = abortSession;
      resultWsAbortRef.current = abortSession;
    } catch (err) {
      audioWsAbortRef.current = null;
      resultWsAbortRef.current = null;

      if (lifecycleId !== lifecycleIdRef.current) {
        await cleanupAudio();
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      if (isModelPreparationError(message)) {
        setError('');
        setDisplayText(`${message}。再次展开会从已下载位置继续。`);
        setAsrStatus('idle');
        startedRef.current = false;
        await cleanupAudio();
        cleanupConnections();
        return;
      }

      setError(message);
      setDisplayText(`识别启动失败：${message}`);
      updateDownloadProgress(null);
      setAsrStatus('error');
      startedRef.current = false;
      await cleanupAudio();
      cleanupConnections();
    }
  }, [
    cleanupAudio,
    cleanupConnections,
    ensureAudioConnection,
    ensureResultConnection,
    ensureSidecarService,
    resetText,
    setAsrStatus,
    setCaptureEnabled,
    startCapture,
    updateDownloadProgress,
  ]);

  const waitForNextFinal = useCallback((afterSerial: number, timeoutMs: number) => {
    if (finalSerialRef.current > afterSerial) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let done = false;
      const complete = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        finalWaitersRef.current = finalWaitersRef.current.filter((waiter) => waiter !== complete);
        resolve();
      };
      const timer = window.setTimeout(complete, timeoutMs);
      finalWaitersRef.current.push(complete);
    });
  }, []);

  const stop = useCallback(async () => {
    if (stopPromiseRef.current) {
      await stopPromiseRef.current;
      return;
    }

    if (!startedRef.current) return;

    audioWsAbortRef.current = null;
    resultWsAbortRef.current = null;
    lifecycleIdRef.current += 1;
    const stopLifecycleId = lifecycleIdRef.current;
    startedRef.current = false;
    setAsrStatus('stopping');
    const finalSerialBeforeStop = finalSerialRef.current;

    const stopTask = (async () => {
      try {
        // Disable capture and stop media stream, but keep AudioContext
        // and WebSocket connections alive for fast restart.
        setCaptureEnabled(false);
        await pauseAudio();

        const audioWs = audioWsRef.current;
        if (audioWs?.readyState === WebSocket.OPEN) {
          audioWs.send(JSON.stringify({ type: 'stop' }));
        }

        void waitForNextFinal(finalSerialBeforeStop, FINAL_RESULT_WAIT_MS).then(() => {
          if (finalTextRef.current) {
            setDisplayText(finalTextRef.current);
          }
        });

        // Only transition to idle if start() hasn't already been called.
        if (stopLifecycleId === lifecycleIdRef.current) {
          setStatus((current) => {
            const nextStatus = current === 'error' ? current : 'idle';
            statusRef.current = nextStatus;
            return nextStatus;
          });
        }
      } finally {
        stopPromiseRef.current = null;
      }
    })();

    stopPromiseRef.current = stopTask;
    await stopTask;
  }, [pauseAudio, setAsrStatus, setCaptureEnabled, waitForNextFinal]);

  return {
    status,
    displayText,
    finalText,
    partialText,
    error,
    downloadProgress,
    start,
    stop,
  };
};
