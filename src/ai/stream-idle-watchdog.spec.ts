import { StreamIdleWatchdog } from './stream-idle-watchdog';

describe('StreamIdleWatchdog', () => {
  const setup = (exemptTools: string[] = ['createArtifact'], firstEventMs?: number) => {
    let now = 0;
    const onIdle = jest.fn();
    const watchdog = new StreamIdleWatchdog(
      { idleMs: 45_000, exemptTools, firstEventMs },
      onIdle,
      () => now,
    );
    return {
      watchdog,
      onIdle,
      advance: (ms: number) => {
        now += ms;
        watchdog.check();
      },
    };
  };

  it('stops a stream that has been quiet for the idle time', () => {
    const { watchdog, onIdle, advance } = setup();
    advance(44_000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(watchdog.hasFired()).toBe(true);
  });

  it('starts counting again after every event', () => {
    const { watchdog, onIdle, advance } = setup();
    advance(40_000);
    watchdog.activity();
    advance(40_000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(5_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('waits for an exempt tool however long it runs', () => {
    const { watchdog, onIdle, advance } = setup();
    watchdog.toolStarted('call_1', 'createArtifact');
    advance(4 * 60_000);
    expect(onIdle).not.toHaveBeenCalled();
    watchdog.toolFinished('call_1');
    advance(44_000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a tool that is not exempt', () => {
    const { watchdog, onIdle, advance } = setup();
    watchdog.toolStarted('call_1', 'getRecentMeetings');
    advance(45_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting while any exempt call is still running', () => {
    const { watchdog, onIdle, advance } = setup();
    watchdog.toolStarted('call_1', 'createArtifact');
    watchdog.toolStarted('call_2', 'createArtifact');
    watchdog.toolFinished('call_1');
    advance(60_000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it('allows the longer wait before the first event of a round', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    advance(119_000);
    expect(onIdle).not.toHaveBeenCalled();
    watchdog.activity();
    advance(44_000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('allows the longer wait again when the next round starts', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    watchdog.activity();
    watchdog.betweenRounds();
    advance(119_000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('allows the longer wait for the round that follows a tool', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    watchdog.activity();
    watchdog.toolStarted('call_1', 'getRecentMeetings');
    watchdog.toolStarted('call_2', 'getMeetingSummary');
    watchdog.toolFinished('call_1');
    // One tool is still running: the short limit.
    advance(44_000);
    expect(onIdle).not.toHaveBeenCalled();
    watchdog.toolFinished('call_2');
    // Its result reaches the stream as output, then the step ends.
    watchdog.activity();
    watchdog.betweenRounds();
    advance(119_000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('keeps the short limit after a tool error the model reports while still streaming', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    watchdog.betweenRounds();
    // An invalid tool call: the error arrives as output, nothing has executed.
    watchdog.activity();
    advance(45_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('keeps the short limit between rounds while a tool is still running', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    watchdog.toolStarted('call_1', 'getRecentMeetings');
    watchdog.toolStarted('call_2', 'getMeetingSummary');
    watchdog.toolFinished('call_1');
    // call_1's result has reached the stream; call_2 has not come back.
    watchdog.betweenRounds();
    advance(45_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('waits for the arguments of an exempt tool however long the model takes to write them', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    watchdog.activity();
    watchdog.toolInputStarted('call_1', 'createArtifact');
    advance(4 * 60_000);
    expect(onIdle).not.toHaveBeenCalled();
    // The call arrives; the tool has not started executing yet.
    watchdog.toolInputFinished('call_1');
    watchdog.activity();
    advance(45_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('gives the arguments of any other tool the longer wait', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    watchdog.activity();
    watchdog.toolInputStarted('call_1', 'delegateToAgent');
    advance(119_000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('forgets unfinished arguments when the round ends', () => {
    const { watchdog, onIdle, advance } = setup(['createArtifact'], 120_000);
    watchdog.toolInputStarted('call_1', 'createArtifact');
    watchdog.toolInputStarted('call_2', 'delegateToAgent');
    watchdog.betweenRounds();
    watchdog.activity();
    advance(45_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('fires once', () => {
    const { onIdle, advance } = setup();
    advance(45_000);
    advance(45_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });
});
