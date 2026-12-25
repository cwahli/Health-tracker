#!/usr/bin/env node
/**
 * v0.3.1 Semantic Matching & Dedupe Library.
 * Ports SYNONYM_GROUPS / SYNONYM_TO_CANONICAL / GENERIC_LABEL_WORDS verbatim
 * from src/liveCompare/sessionInventory.ts (Contract #934), extended with
 * Unicode normU() from e19/e19_lib.mjs so CJK/non-Latin text stays intact.
 */
import { normU, tokenizeU, dedupeExactNormU } from '../e19/e19_lib.mjs';

export { normU, tokenizeU, dedupeExactNormU };

const GENERIC_LABEL_WORDS = new Set([
  'jar', 'jars', 'bagged', 'bag', 'bags', 'bottle', 'bottles', 'pack', 'packs',
  'packet', 'packets', 'package', 'packages', 'packaging', 'frozen', 'of',
  'sliced', 'mini', 'box', 'boxed', 'tub', 'can', 'tin', 'wrapped', 'in', 'the',
]);

// Verbatim core groups from src/liveCompare/sessionInventory.ts + food-aisle pairs
export const SYNONYM_GROUPS = [
  ['peanut butter', 'beurre de cacahuete', 'pate a tartiner aux cacahuetes', 'cacahuete', 'arachide'],
  ['jam', 'fruit spread', 'confiture de fruits', 'confiture', 'preserve', 'preserves', 'marmelade'],
  ['sausage', 'saucisson', 'dry cured sausage', 'saucisson sec', 'saucisse'],
  ['soy sauce', 'sauce soja', 'soja', 'soya sauce'],
  ['mustard', 'moutarde'],
  ['honey', 'miel'],
  ['olive', 'olives', 'olivas', 'elies'],
  ['yogurt', 'yoghurt', 'yaourt', 'yahourt'],
  ['cheese', 'fromage', 'queso'],
  ['butter', 'beurre'],
  ['milk', 'lait', 'leche'],
  ['shrimp', 'prawn', 'crevette', 'crevettes', 'gamba'],
  ['fish', 'poisson', 'pescado', 'colin', 'cod', 'cabillaud'],
  ['chicken', 'poulet', 'pollo'],
  ['soup', 'soupe', 'sopa', 'minestrone'],
  ['mayonnaise', 'mayo'],
  ['ketchup', 'tomato sauce', 'sauce tomate'],
  ['bread', 'pain de mie', 'pain', 'pan'],
  ['biscuit', 'biscuits', 'cookie', 'cookies', 'galette', 'galettes', 'wafer', 'wafers', 'gaufrette', 'gaufrettes'],
  ['ice cream', 'glace', 'batonnet', 'batonnets'],
  ['mushroom', 'mushrooms', 'champignon', 'champignons'],
  ['pepper', 'peppers', 'poivron', 'poivrons'],
  ['leek', 'leeks', 'poireau', 'poireaux'],
];

export const SYNONYM_TO_CANONICAL = (() => {
  const table = new Map();
  for (const group of SYNONYM_GROUPS) {
    const canonical = group[0];
    for (const phrase of group) {
      const key = normU(phrase);
      if (key) table.set(key, canonical);
    }
  }
  return table;
})();

const SYNONYM_PHRASES = [...SYNONYM_TO_CANONICAL.keys()].sort((a, b) => b.length - a.length);
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function canonicalLabelTextU(label) {
  const normalized = normU(label);
  if (!normalized) return '';
  if (CJK_RE.test(normalized)) return normalized; // preserve CJK intact
  const tokens = normalized.split(' ').filter(Boolean);
  const canonical = [];
  for (let i = 0; i < tokens.length;) {
    let matched = null;
    for (const phrase of SYNONYM_PHRASES) {
      const parts = phrase.split(' ');
      if (i + parts.length > tokens.length) continue;
      let ok = true;
      for (let k = 0; k < parts.length; k += 1) {
        if (tokens[i + k] !== parts[k]) { ok = false; break; }
      }
      if (ok) { matched = phrase; break; }
    }
    if (matched) {
      canonical.push(SYNONYM_TO_CANONICAL.get(matched) || matched);
      i += matched.split(' ').length;
    } else {
      canonical.push(tokens[i]);
      i += 1;
    }
  }
  const out = [];
  for (const token of canonical) {
    if (!token || GENERIC_LABEL_WORDS.has(token)) continue;
    if (out[out.length - 1] === token) continue;
    out.push(token);
  }
  return out.join(' ');
}

/** Semantic match for visual items (SYNONYM_TO_CANONICAL + normU + substring/Jaccard>=0.55). */
export function labelsMatchSemantic(a, b, minJaccard = 0.55) {
  const na = normU(a), nb = normU(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (CJK_RE.test(na) || CJK_RE.test(nb)) return na === nb;
  const ca = canonicalLabelTextU(a);
  const cb = canonicalLabelTextU(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  const pa = ` ${ca} `, pb = ` ${cb} `;
  if (ca.length >= 4 && cb.length >= 4 && (pa.includes(pb) || pb.includes(pa))) return true;
  const sa = new Set(ca.split(' ').filter((w) => w.length >= 2));
  const sb = new Set(cb.split(' ').filter((w) => w.length >= 2));
  if (!sa.size || !sb.size) return false;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  return (inter / (sa.size + sb.size - inter)) >= minJaccard;
}

/** Dedupe visual item objects [{n,c}] semantically, keeping longest name & max conf. */
export function dedupeVisualSemantic(items, minJaccard = 0.55) {
  const clusters = [];
  for (const raw of items || []) {
    const n = String(typeof raw === 'string' ? raw : (raw?.n ?? raw?.name ?? raw?.label ?? '')).replace(/\s+/g, ' ').trim();
    const c = typeof raw === 'object' && Number.isFinite(Number(raw?.c)) ? Number(raw.c) : 0.7;
    if (!n || !normU(n)) continue;
    const idx = clusters.findIndex((cl) => labelsMatchSemantic(cl.n, n, minJaccard));
    if (idx < 0) {
      clusters.push({ n, c });
    } else {
      if (n.length > clusters[idx].n.length) clusters[idx].n = n;
      if (c > clusters[idx].c) clusters[idx].c = c;
    }
  }
  return clusters;
}

/** Dedupe menu/text item objects strictly by exact normU, keeping longest surface form & max conf. */
export function dedupeTextExact(items) {
  const map = new Map();
  const out = [];
  for (const raw of items || []) {
    const n = String(typeof raw === 'string' ? raw : (raw?.n ?? raw?.name ?? raw?.label ?? '')).replace(/\s+/g, ' ').trim();
    const c = typeof raw === 'object' && Number.isFinite(Number(raw?.c)) ? Number(raw.c) : 0.7;
    const k = normU(n);
    if (!k) continue;
    const idx = map.get(k);
    if (idx === undefined) {
      map.set(k, out.length);
      out.push({ n, c });
    } else {
      if (n.length > out[idx].n.length) out[idx].n = n;
      if (c > out[idx].c) out[idx].c = c;
    }
  }
  return out;
}
