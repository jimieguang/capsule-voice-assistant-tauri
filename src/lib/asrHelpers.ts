export const isModelPreparationError = (message: string) =>
  message.includes('下载') || message.includes('模型');

export const modelFileLabel = (file: string) => file.split(/[\\/]/).pop() || file;

export const isAudioClientBusyError = (message: string) =>
  message.includes('another audio client is already connected');

export const clampPercent = (value: number) => Math.max(0, Math.min(100, value));

export interface ViewportPosition {
  x: number;
  y: number;
}

export const clampPositionToViewport = (
  pos: ViewportPosition,
  width: number,
  height: number,
): ViewportPosition => {
  const min = 75;
  const maxX = Math.max(min, width - min);
  const maxY = Math.max(min, height - min);

  return {
    x: Math.max(min, Math.min(pos.x, maxX)),
    y: Math.max(min, Math.min(pos.y, maxY)),
  };
};
