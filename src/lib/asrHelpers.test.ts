import { describe, expect, it } from 'vitest';
import {
  clampPercent,
  clampPositionToViewport,
  isAudioClientBusyError,
  isModelPreparationError,
  modelFileLabel,
} from './asrHelpers';

describe('isModelPreparationError', () => {
  it('detects download and model related messages', () => {
    expect(isModelPreparationError('首次使用需要下载 SenseVoice 模型')).toBe(true);
    expect(isModelPreparationError('模型目录不可写')).toBe(true);
    expect(isModelPreparationError('WebSocket connection timed out')).toBe(false);
  });
});

describe('modelFileLabel', () => {
  it('returns the file name from unix and windows paths', () => {
    expect(modelFileLabel('model/model.onnx')).toBe('model.onnx');
    expect(modelFileLabel('model\\tokens.txt')).toBe('tokens.txt');
  });
});

describe('isAudioClientBusyError', () => {
  it('detects sidecar single-client rejection', () => {
    expect(isAudioClientBusyError('another audio client is already connected')).toBe(true);
    expect(isAudioClientBusyError('audio websocket closed before ready')).toBe(false);
  });
});

describe('clampPercent', () => {
  it('clamps values into 0..100', () => {
    expect(clampPercent(-5)).toBe(0);
    expect(clampPercent(42.5)).toBe(42.5);
    expect(clampPercent(120)).toBe(100);
  });
});

describe('clampPositionToViewport', () => {
  it('keeps the capsule inside the viewport bounds', () => {
    expect(clampPositionToViewport({ x: 200, y: 300 }, 800, 600)).toEqual({ x: 200, y: 300 });
    expect(clampPositionToViewport({ x: 10, y: 900 }, 800, 600)).toEqual({ x: 75, y: 525 });
    expect(clampPositionToViewport({ x: 900, y: 10 }, 800, 600)).toEqual({ x: 725, y: 75 });
  });
});
