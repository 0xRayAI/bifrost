// Optional card fields: lane and handoff_to. Lane defaults to product, or to a
// known lane from an optional owner-to-lane map the caller passes in.
export const CARD_LANES = ['product', 'growth', 'knowledge', 'intake', 'credible', 'budget'];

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
