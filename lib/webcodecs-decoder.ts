'use client';

export interface DecoderStats {
  decodedFps: number;
  width: number;
  height: number;
  framesDecoded: number;
  keyframesDecoded: number;
  queueSize: number;
}

export class AnnexBChannelDecoder {
  private decoder: VideoDecoder | null = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private hasSyncedKeyframe = false;
  private framesDecoded = 0;
  private keyframesDecoded = 0;
  private windowFrames = 0;
  private width = 0;
  private height = 0;
  private statsTimer: number | null = null;
  private onStats?: (stats: DecoderStats) => void;
  private onError?: (err: string) => void;

  constructor(
    canvas: HTMLCanvasElement,
    callbacks?: {
      onStats?: (stats: DecoderStats) => void;
      onError?: (err: string) => void;
    },
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.onStats = callbacks?.onStats;
    this.onError = callbacks?.onError;

    this.initDecoder();

    this.statsTimer = window.setInterval(() => {
      this.onStats?.({
        decodedFps: this.windowFrames,
        width: this.width,
        height: this.height,
        framesDecoded: this.framesDecoded,
        keyframesDecoded: this.keyframesDecoded,
        queueSize: this.decoder?.decodeQueueSize ?? 0,
      });
      this.windowFrames = 0;
    }, 1000);
  }

  private initDecoder(): void {
    if (typeof VideoDecoder === 'undefined') {
      this.onError?.('WebCodecs VideoDecoder is not supported in this browser.');
      return;
    }

    this.decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        try {
          if (
            this.canvas.width !== frame.displayWidth ||
            this.canvas.height !== frame.displayHeight
          ) {
            this.canvas.width = frame.displayWidth;
            this.canvas.height = frame.displayHeight;
            this.width = frame.displayWidth;
            this.height = frame.displayHeight;
          }
          this.ctx?.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
          this.framesDecoded += 1;
          this.windowFrames += 1;
        } finally {
          frame.close();
        }
      },
      error: (err: DOMException) => {
        this.hasSyncedKeyframe = false;
        this.onError?.(`Decoder reset: ${err.message}`);
        this.resetDecoder();
      },
    });

    this.decoder.configure({
      codec: 'avc1.420028',
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    });
  }

  private resetDecoder(): void {
    try {
      this.decoder?.close();
    } catch {
      // ignore
    }
    this.decoder = null;
    this.hasSyncedKeyframe = false;
    this.initDecoder();
  }

  feedPacket(payload: Uint8Array, isKeyframe: boolean, timestampUs: bigint): void {
    if (!this.decoder || this.decoder.state !== 'configured') return;

    if (!this.hasSyncedKeyframe) {
      if (!isKeyframe) return;
      this.hasSyncedKeyframe = true;
    }

    // Prevent decoder backlog on mobile CPUs
    if (this.decoder.decodeQueueSize > 4 && !isKeyframe) {
      return;
    }

    if (isKeyframe) {
      this.keyframesDecoded += 1;
    }

    try {
      const chunk = new EncodedVideoChunk({
        type: isKeyframe ? 'key' : 'delta',
        timestamp: Number(timestampUs % BigInt(Number.MAX_SAFE_INTEGER)),
        data: payload,
      });
      this.decoder.decode(chunk);
    } catch {
      this.hasSyncedKeyframe = false;
    }
  }

  destroy(): void {
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    try {
      if (this.decoder && this.decoder.state !== 'closed') {
        this.decoder.close();
      }
    } catch {
      // ignore
    }
    this.decoder = null;
  }
}
