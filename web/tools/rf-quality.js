// Overall link quality used consistently by the 2D path and 3D Fresnel
// overlay. A clear segment is not painted "good" when the link as a whole is
// degraded by diffraction or a blocked Fresnel zone.

export function qualityFor(result) {
  const r = result || {};
  const blocked = r.line_of_sight === false;
  const deygout = Number(r.deygout_db || 0);
  const minClear = r.min_fresnel_clearance == null ? 1 : Number(r.min_fresnel_clearance);
  const degraded = blocked || r.sixty_pct_clear === false || deygout > 3 || minClear < 0.6;
  const severe = blocked || deygout > 10 || minClear < 0;
  const kind = severe ? "blocked" : degraded ? "degraded" : "good";
  const label = kind === "blocked" ? "Blocked / severe loss" : kind === "degraded" ? "Degraded signal" : "Clear signal";
  const color = kind === "blocked" ? "#ef4444" : kind === "degraded" ? "#f59e0b" : "#22c55e";
  return { kind, label, color, blocked, degraded, severe, deygout, minClear };
}

// Segment colour: local obstruction always wins; otherwise use the overall
// link quality so an unobstructed valley section is not shown as green when
// the end-to-end link is already degraded.
export function segmentColor(a, b, q) {
  const hit = a.g + a.b > a.los || b.g + b.b > b.los;
  const partial = a.g + a.b > a.los - 0.6 * a.f1 || b.g + b.b > b.los - 0.6 * b.f1;
  if (hit) return "#ef4444";
  if (q?.severe) return "#ef4444";
  if (q?.degraded) return "#f59e0b";
  if (partial) return "#f59e0b";
  return "#22c55e";
}
