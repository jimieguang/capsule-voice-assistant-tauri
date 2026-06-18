import { useCallback, useMemo, useRef, useState } from 'react';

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

const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 800;
const CONNECTION_TIMEOUT_MS = 5000;
const CONTROL_TIMEOUT_MS = 5000;
const FINAL_RESULT_WAIT_MS = 5000;
const MAX_AUDIO_BUFFERED_BYTES = FRAME_SAMPLES * Float32Array.BYTES_PER_ELEMENT * 20;
const WORKLET_FLUSH_GRACE_MS = 60;
const PARTIAL_UI_INTERVAL_MS = 100;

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

  const statusRef = useRef<AsrStatus>('idle');
  const resultWsRef = useRef<WebSocket | null>(null);
  const audioWsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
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

  const setAsrStatus = useCallback((nextStatus: AsrStatus) => {
    statusRef.current = nextStatus;
    setStatus(nextStatus);
  }, []);

  const closeWs = (ws: WebSocket | null) => {
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // Ignore cleanup errors.
    }
  };

  const cleanupAudio = useCallback(async () => {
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

    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;

    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      await audioContextRef.current.close();
    }
    audioContextRef.current = null;
  }, []);

  const cleanupConnections = useCallback(() => {
    closeWs(resultWsRef.current);
    closeWs(audioWsRef.current);
    resultWsRef.current = null;
    audioWsRef.current = null;
    finalWaitersRef.current.splice(0).forEach((resolve) => resolve());
  }, []);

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
        setDisplayText(text);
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

    closeWs(existing);
    const resultWs = new WebSocket(resultUrl);
    resultWs.addEventListener('message', handleResultMessage);
    resultWsRef.current = resultWs;
    await waitForOpen(resultWs);
    return resultWs;
  }, [handleResultMessage, resultUrl]);

  const ensureAudioConnection = useCallback(async () => {
    const existing = audioWsRef.current;
    if (existing?.readyState === WebSocket.OPEN) {
      return existing;
    }

    closeWs(existing);
    const audioWs = new WebSocket(audioUrl);
    audioWs.binaryType = 'arraybuffer';
    audioWsRef.current = audioWs;
    await waitForOpen(audioWs);
    await waitForAudioMessage(audioWs, 'audio.ready');
    return audioWs;
  }, [audioUrl]);

  const startCapture = useCallback(async (audioWs: WebSocket) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const audioContext = new AudioContext();

    await audioContext.audioWorklet.addModule('/sensevoice-audio-worklet.js');

    const sourceNode = audioContext.createMediaStreamSource(stream);
    const workletNode = new AudioWorkletNode(audioContext, 'sensevoice-audio-worklet', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        targetSampleRate: TARGET_SAMPLE_RATE,
        frameSamples: FRAME_SAMPLES,
      },
    });
    const silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event: MessageEvent<{ type?: string; samples?: ArrayBuffer }>) => {
      if (event.data?.type !== 'audio-frame' || !event.data.samples) return;
      if (audioWs.readyState !== WebSocket.OPEN) return;
      if (audioWs.bufferedAmount > MAX_AUDIO_BUFFERED_BYTES) return;
      audioWs.send(event.data.samples);
    };

    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioContext.destination);

    mediaStreamRef.current = stream;
    audioContextRef.current = audioContext;
    sourceNodeRef.current = sourceNode;
    workletNodeRef.current = workletNode;
    silentGainRef.current = silentGain;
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

    try {
      if (stopPromiseRef.current) {
        await stopPromiseRef.current;
        if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;
      }

      await ensureResultConnection();
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;

      const audioWs = await ensureAudioConnection();
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) return;

      audioWs.send(JSON.stringify({ type: 'start' }));
      await waitForAudioMessage(audioWs, 'audio.started');
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) {
        if (audioWs.readyState === WebSocket.OPEN) {
          audioWs.send(JSON.stringify({ type: 'stop' }));
        }
        return;
      }

      await startCapture(audioWs);
      if (lifecycleId !== lifecycleIdRef.current || !startedRef.current) {
        await cleanupAudio();
        if (audioWs.readyState === WebSocket.OPEN) {
          audioWs.send(JSON.stringify({ type: 'stop' }));
        }
        return;
      }

      setAsrStatus('recording');
    } catch (err) {
      if (lifecycleId !== lifecycleIdRef.current) {
        await cleanupAudio();
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setDisplayText(`识别启动失败：${message}`);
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
    resetText,
    setAsrStatus,
    startCapture,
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

    lifecycleIdRef.current += 1;
    const stopLifecycleId = lifecycleIdRef.current;
    startedRef.current = false;
    setAsrStatus('stopping');
    const finalSerialBeforeStop = finalSerialRef.current;

    const stopTask = (async () => {
      try {
        const waitForFinal = waitForNextFinal(finalSerialBeforeStop, FINAL_RESULT_WAIT_MS);
        await cleanupAudio();

        const audioWs = audioWsRef.current;
        if (audioWs?.readyState === WebSocket.OPEN) {
          audioWs.send(JSON.stringify({ type: 'stop' }));
          await waitForAudioMessage(audioWs, 'audio.stopped').catch(() => {});
        }

        await waitForFinal;
        if (stopLifecycleId !== lifecycleIdRef.current) return;

        setStatus((current) => {
          const nextStatus = current === 'error' ? current : 'idle';
          statusRef.current = nextStatus;
          return nextStatus;
        });
      } finally {
        stopPromiseRef.current = null;
      }
    })();

    stopPromiseRef.current = stopTask;
    await stopTask;
  }, [cleanupAudio, cleanupConnections, setAsrStatus, waitForNextFinal]);

  return {
    status,
    displayText,
    finalText,
    partialText,
    error,
    start,
    stop,
  };
};
