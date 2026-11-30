// Optional card fields: lane and handoff_to. Lane defaults to product, or to a
// known lane from an optional owner-to-lane map the caller passes in.
import fs from 'node:fs';
import path from 'node:path';

export const CARD_LANES = ['product', 'growth', 'knowledge', 'intake', 'credible', 'budget'];

// A fleet's owner-to-lane map: CARD_LANES_FILE (relative to root, or absolute), else collector/card-lanes.json.
// Shape: { "owners": { "<seat id>": "<lane>" } }. Unknown lanes are dropped. A missing or bad file is an empty map.
export function loadLaneOwners({ env = process.env, root = '.' } = {}) {
  const file = String(env.CARD_LANES_FILE || '').trim() || path.join('collector', 'card-lanes.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8')); } catch { return {}; }
  const owners = raw && raw.owners && typeof raw.owners === 'object' && !Array.isArray(raw.owners) ? raw.owners : {};
  const out = {};
  for (const [key, value] of Object.entries(owners)) {
    const id = String(key || '').trim().toLowerCase();
    const lane = String(value || '').trim().toLowerCase();
    if (id && CARD_LANES.includes(lane)) out[id] = lane;
  }
  return out;
}

export function defaultLane(owner, owners = {}) {
  const id = String(owner || '').trim().toLowerCase();
  const map = owners && typeof owners === 'object' && !Array.isArray(owners) ? owners : {};
  const mapped = String(map[id] || '').trim().toLowerCase();
  return CARD_LANES.includes(mapped) ? mapped : 'product';
}

export function normalizeLane(value, owner, owners) {
  const lane = String(value || '').trim().toLowerCase();
  return CARD_LANES.includes(lane) ? lane : defaultLane(owner, owners);
}

export function normalizeHandoffTo(value) {
  const id = String(value || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{1,15}$/.test(id) ? id : '';
}

export function applyCardFields(card, owners) {
  if (!card || typeof card !== 'object') return card;
  const lane = normalizeLane(card.lane, card.owner, owners);
  const handoff = normalizeHandoffTo(card.handoff_to);
  const out = { ...card, lane };
  if (handoff) out.handoff_to = handoff;
  else delete out.handoff_to;
  return out;
}

export function preserveCardFields(prev, next) {
  if (!next) return prev;
  if (!prev) return next;
  const out = { ...next };
  if ((out.lane == null || out.lane === '') && prev.lane) out.lane = prev.lane;
  if ((out.handoff_to == null || out.handoff_to === '') && prev.handoff_to) out.handoff_to = prev.handoff_to;
  return out;
}
