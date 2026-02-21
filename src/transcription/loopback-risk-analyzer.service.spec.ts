import { LoopbackRiskAnalyzerService } from './loopback-risk-analyzer.service';

function sine(count: number, phase = 0): Float32Array {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = Math.sin((i + phase) * 0.08) * 0.3;
  }
  return out;
}

function noise(count: number, seed = 1): Float32Array {
  let value = seed;
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    value = (value * 1103515245 + 12345) % 2147483648;
    out[i] = ((value / 2147483648) * 2 - 1) * 0.3;
  }
  return out;
}

describe('LoopbackRiskAnalyzerService', () => {
  it('marks overlap when both channels active but low correlation', () => {
    const svc = new LoopbackRiskAnalyzerService();
    const sampleRate = 16000;
    const t = Date.now();

    svc.ingestChunk('m1', 'system', noise(8000, 5), sampleRate, t, 0.72);
    svc.ingestChunk(
      'm1',
      'microphone',
      noise(8000, 777),
      sampleRate,
      t + 50,
      0.72,
    );

    const snapshot = svc.getSnapshot('m1');
    expect(snapshot?.systemSpeechActive).toBe(true);
    expect(snapshot?.micSpeechActive).toBe(true);
    expect(snapshot?.overlap).toBe(true);
  });

  it('emits high echo-risk event after sustained high correlation', () => {
    const svc = new LoopbackRiskAnalyzerService();
    const sampleRate = 16000;
    const now = Date.now();
    const base = sine(8000, 0);

    // System frame first.
    svc.ingestChunk('m2', 'system', base, sampleRate, now, 0.72);
    // Mic frame that is delayed copy to simulate echo (about 80ms lag).
    const delayed = new Float32Array(base.length);
    for (let i = 1280; i < base.length; i++) {
      delayed[i] = base[i - 1280];
    }

    svc.ingestChunk('m2', 'microphone', delayed, sampleRate, now + 100, 0.72);
    const riskFromSystem = svc.ingestChunk(
      'm2',
      'system',
      base,
      sampleRate,
      now + 2100,
      0.72,
    );
    const riskFromMic = svc.ingestChunk(
      'm2',
      'microphone',
      delayed,
      sampleRate,
      now + 2200,
      0.72,
    );
    const risk = riskFromSystem ?? riskFromMic;

    expect(risk?.riskLevel).toBe('high');
    expect(risk?.recommendedAction).toBe('switch_to_headset');
  });
});
