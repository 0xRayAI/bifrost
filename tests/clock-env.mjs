// A spawned server replaces env and drops a shifted clock (faketime sets
// LD_PRELOAD and FAKETIME*). Copy those through so Date.now() here and in
// the server are the same instant. Empty when the clock is not shifted.
export function clockEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value === '') continue;
    if (key === 'LD_PRELOAD' || key.startsWith('FAKETIME')) out[key] = value;
  }
  return out;
}
