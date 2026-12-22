const CELL = 0.01; // about 1.1 km

export function distanceM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** In-memory grid index: O(1) writes, nearest search touches only nearby cells. */
export class RiderIndex {
  constructor(offlineMs) { this.offlineMs = offlineMs; this.riders = new Map(); this.cells = new Map(); }
  key(lat, lng) { return `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`; }

  ping(riderId, { lat, lng }, now = Date.now()) {
    const prev = this.riders.get(riderId);
    const cell = this.key(lat, lng);
    let speed = prev?.speed ?? 6;
    if (prev && now - prev.at >= 1000) {
      const v = distanceM(prev, { lat, lng }) / ((now - prev.at) / 1000);
      if (v > 1 && v < 20) speed = 0.7 * speed + 0.3 * v;
    }
    if (prev && prev.cell !== cell) this.cells.get(prev.cell)?.delete(riderId);
    if (!this.cells.has(cell)) this.cells.set(cell, new Set());
    this.cells.get(cell).add(riderId);
    this.riders.set(riderId, { lat, lng, at: now, cell, speed });
  }

  get(riderId, now = Date.now()) {
    const r = this.riders.get(riderId);
    return r && now - r.at < this.offlineMs ? r : null;
  }

  nearby(center, radiusM, now = Date.now()) {
    const dLat = Math.ceil(radiusM / 111_000 / CELL);
    const dLng = Math.ceil(radiusM / (111_000 * Math.max(0.1, Math.cos(center.lat * Math.PI / 180))) / CELL);
    const cy = Math.floor(center.lat / CELL), cx = Math.floor(center.lng / CELL);
    const out = [];
    for (let y = cy - dLat; y <= cy + dLat; y++)
      for (let x = cx - dLng; x <= cx + dLng; x++)
        for (const riderId of this.cells.get(`${y}:${x}`) ?? []) {
          const r = this.get(riderId, now);
          const d = r && distanceM(center, r);
          if (r && d <= radiusM) out.push({ riderId, distance: d });
        }
    return out.sort((a, b) => a.distance - b.distance);
  }

  sweep(now = Date.now()) {
    const gone = [];
    for (const [riderId, r] of this.riders)
      if (now - r.at >= this.offlineMs) { this.cells.get(r.cell)?.delete(riderId); this.riders.delete(riderId); gone.push(riderId); }
    return gone;
  }
}
