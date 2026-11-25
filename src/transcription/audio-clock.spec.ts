import { AudioClock } from './audio-clock';

const T = 1_764_000_000_000;

describe('AudioClock', () => {
  it('returns null before any audio', () => {
    expect(new AudioClock().toEpochMs(0)).toBeNull();
  });

  it('maps continuous audio to the first chunk plus elapsed audio', () => {
    const clock = new AudioClock();
    clock.append(0, 1000, T);
    clock.append(1000, 2000, T + 1000);
    expect(clock.toEpochMs(1500)).toBe(T + 1500);
  });

  it('keeps audio after a gap on the capture time of its own chunk', () => {
    const clock = new AudioClock();
    clock.append(0, 1000, T);
    clock.append(1000, 2000, T + 1000);
    clock.append(2000, 3000, T + 5000);
    clock.append(3000, 4000, T + 6000);
    expect(clock.toEpochMs(500)).toBe(T + 500);
    expect(clock.toEpochMs(2500)).toBe(T + 5500);
    expect(clock.toEpochMs(3999)).toBe(T + 6999);
  });

  it('follows send-time stamps that jitter and bunch up after a stall', () => {
    const clock = new AudioClock();
    clock.append(0, 100, T + 12);
    clock.append(100, 200, T + 108);
    clock.append(200, 300, T + 3_200);
    clock.append(300, 400, T + 3_201);
    clock.append(400, 500, T + 3_405);
    expect(clock.toEpochMs(150)).toBe(T + 162);
    expect(clock.toEpochMs(350)).toBe(T + 3_251);
    expect(clock.toEpochMs(450)).toBe(T + 3_455);
  });

  it('extrapolates past the newest chunk and before the oldest one kept', () => {
    const clock = new AudioClock();
    clock.append(1000, 2000, T);
    expect(clock.toEpochMs(2500)).toBe(T + 1500);
    expect(clock.toEpochMs(500)).toBe(T - 500);
  });

  it('forgets spans far behind the newest audio', () => {
    const clock = new AudioClock();
    clock.append(0, 1000, T);
    clock.append(1000, 2000, T + 60_000);
    clock.append(2000, 602_000, T + 61_000);
    expect(clock.toEpochMs(1500)).toBe(T + 60_500);
    expect(clock.toEpochMs(500)).toBe(T + 59_500);
  });
});
