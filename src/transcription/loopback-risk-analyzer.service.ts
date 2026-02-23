import { Injectable } from '@nestjs/common';
import type { EchoRiskPayload } from './transcription.types';

type Source = 'system' | 'microphone';

interface SourceFrame {
  samples: Float32Array;
  timestampMs: number;
  sampleRate: number;
  rms: number;
  speechActive: boolean;
}

interface RiskSnapshot {
  updatedAt: number;
  correlation: number;
  micSpeechActive: boolean;
  systemSpeechActive: boolean;
  highLoopback: boolean;
  overlap: boolean;
}

interface MeetingState {
  latest: Partial<Record<Source, SourceFrame>>;
  snapshot: RiskSnapshot;
  highRiskStartedAt: number | null;
  lastRiskEmitAt: number;
}

@Injectable()
export class LoopbackRiskAnalyzerService {
  private readonly meetings = new Map<string, MeetingState>();
  private readonly vadThreshold = 0.02;

  ingestChunk(
    meetingId: string,
    source: Source,
    samples: Float32Array,
    sampleRate: number,
    timestampMs: number,
    corrThreshold = 0.72,
    highRiskHoldMs = 2000,
  ): EchoRiskPayload | null {
    const state = this.getState(meetingId);
    const rms = this.computeRms(samples);
    const frame: SourceFrame = {
      samples,
      timestampMs,
      sampleRate,
      rms,
      speechActive: rms >= this.vadThreshold,
    };

    state.latest[source] = frame;

    const mic = state.latest.microphone;
    const system = state.latest.system;
    if (!mic || !system) {
      return null;
    }

    const correlation = this.computeLagCorrelation(
      mic.samples,
      system.samples,
      sampleRate,
    );

    const highLoopback = Boolean(
      system.speechActive && mic.speechActive && correlation >= corrThreshold,
    );
    const overlap = Boolean(
      system.speechActive && mic.speechActive && correlation < corrThreshold,
    );

    state.snapshot = {
      updatedAt: timestampMs,
      correlation,
      micSpeechActive: mic.speechActive,
      systemSpeechActive: system.speechActive,
      highLoopback,
      overlap,
    };

    if (!highLoopback) {
      state.highRiskStartedAt = null;
      return null;
    }

    if (state.highRiskStartedAt === null) {
      state.highRiskStartedAt = timestampMs;
      return null;
    }

    const highDurationMs = timestampMs - state.highRiskStartedAt;
    const shouldEmit =
      highDurationMs >= highRiskHoldMs &&
      timestampMs - state.lastRiskEmitAt >= 60000;
    if (!shouldEmit) {
      return null;
    }

    state.lastRiskEmitAt = timestampMs;
    return {
      meetingId,
      riskLevel: 'high',
      correlation,
      recommendedAction: 'switch_to_headset',
    };
  }

  getSnapshot(meetingId: string): RiskSnapshot | null {
    const state = this.meetings.get(meetingId);
    if (!state) {
      return null;
    }
    return state.snapshot;
  }

  private getState(meetingId: string): MeetingState {
    const existing = this.meetings.get(meetingId);
    if (existing) {
      return existing;
    }

    const created: MeetingState = {
      latest: {},
      snapshot: {
        updatedAt: 0,
        correlation: 0,
        micSpeechActive: false,
        systemSpeechActive: false,
        highLoopback: false,
        overlap: false,
      },
      highRiskStartedAt: null,
      lastRiskEmitAt: 0,
    };
    this.meetings.set(meetingId, created);
    return created;
  }

  private computeRms(samples: Float32Array): number {
    if (samples.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      sum += sample * sample;
    }
    return Math.sqrt(sum / samples.length);
  }

  private computeLagCorrelation(
    mic: Float32Array,
    system: Float32Array,
    sampleRate: number,
  ): number {
    if (mic.length < 64 || system.length < 64) {
      return 0;
    }

    const maxLag = Math.min(Math.floor(sampleRate * 0.25), mic.length - 1);
    const minLag = Math.min(Math.floor(sampleRate * 0.04), maxLag);
    if (maxLag <= minLag) {
      return 0;
    }

    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const corrDelayedMic = this.normalizedCorrelationShifted(
        mic,
        system,
        lag,
        true,
      );
      const corrDelayedSystem = this.normalizedCorrelationShifted(
        mic,
        system,
        lag,
        false,
      );
      best = Math.max(best, corrDelayedMic, corrDelayedSystem);
    }

    return best;
  }

  private normalizedCorrelationShifted(
    mic: Float32Array,
    system: Float32Array,
    lag: number,
    micDelayed: boolean,
  ): number {
    const len = Math.min(mic.length - lag, system.length - lag);
    if (len <= 32) return 0;

    let dot = 0;
    let energyMic = 0;
    let energySystem = 0;
    for (let i = 0; i < len; i++) {
      const m = micDelayed ? mic[i + lag] : mic[i];
      const s = micDelayed ? system[i] : system[i + lag];
      dot += m * s;
      energyMic += m * m;
      energySystem += s * s;
    }

    const denom = Math.sqrt(energyMic * energySystem);
    if (denom <= 1e-6) return 0;
    return Math.abs(dot / denom);
  }
}
