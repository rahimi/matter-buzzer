/** The tests shorten waiting times with this; nothing else sets it. */
const speedup = Number(process.env.BUZZERCTL_TEST_SPEEDUP) || 1;

export const scaled = milliseconds => milliseconds / speedup;
