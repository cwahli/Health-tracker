#!/usr/bin/env node
/**
 * Step 1 — Build tightened product_type_aliases_strict.json from the audit
 * product_type_aliases.json, removing cross-category leaks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const srcPath = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26/audit_v26_ceiling/product_type_aliases.json');
const src = JSON.parse(fs.readFileSync(srcPath, 'utf8'));

const items = src.items.map((it) => ({ ...it, type_aliases: [...it.type_aliases] }));
const adjustments = {
  'soda / soft drink can': ['energy drink', 'red bull', 'monster energy', 'can'],
  'frozen potato gratin': ['kartoffelchips', 'potato chips', 'chips', 'potato', 'potatoes', 'kartoffel'],
  'frozen potato': ['kartoffelchips', 'potato chips', 'chips', 'potato', 'potatoes', 'kartoffel'],
  'ice cream / frozen dessert': ['milk chocolate bar', 'chocolate bar', 'bar', 'bars', 'ice cream box', 'frozen dessert'],
  'condiment / spread jar': ['jar'],
  'prepared food container': ['container', 'custard', 'pudding', 'jelly', 'packaged food'],
  'jam / sweet spread': ['spread', 'pate'],
  'frozen vegetables': ['frozen food', 'frozen food in white and green 1 kg bag', 'soup', 'frozen vegetable bag (brown label)', 'frozen vegetable bag (back label)', 'legumes anciens', 'frozen green vegetable bag', 'frozen vegetable bag'],
  'frozen white fish': ['salmon', 'saumon', 'tartare', 'tartare de saumon'],
  'sweet biscuits / cookies': ['lu', 'bn', 'pim', 'choco', 'chocolat', 'chocolate biscuit', 'chocolate wafer', 'chocolate hazelnut biscuit'],
  'sponge cake / genoise': ['cake', 'gateau', 'fraise', 'framboise', 'cerise', 'orange', 'chocolat', 'fourree', 'fourrees'],
  'cake / pastry': ['dessert'],
  'dairy dessert tub': ['dessert'],
  'frozen dessert assortment': ['assortment', 'ice cream assortment'],
  'chocolates / pralines': ['collection'],
};

for (const it of items) {
  const low = String(it.food_name).toLowerCase();
  if (/tartares de saumon/.test(low)) {
    it.product_type = 'salmon tartare';
    it.type_aliases = ['salmon tartare', 'tartare de saumon', 'tartare', 'salmon'];
    continue;
  }
  const rm = adjustments[it.product_type];
  if (rm) it.type_aliases = it.type_aliases.filter((a) => !rm.includes(a));
  it.type_aliases = [...new Set(it.type_aliases)];
}

const out = {
  benchmark_sha256: src.benchmark_sha256,
  description: 'TIGHTENED product-type aliases (cross-category leaks removed) — honest Product-Type baseline.',
  source: 'audit_v26_ceiling/product_type_aliases.json',
  strict_adjustments: adjustments,
  extra_changes: {
    'salmon tartare': 'Auchan 2 Tartares de Saumon moved out of frozen white fish into its own salmon tartare type',
    'short/generic aliases': 'removed bare food/jar/container/dessert/assortment/collection tokens that could credit wrong food types',
  },
  items,
};
fs.writeFileSync(path.join(__dirname, 'product_type_aliases_strict.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`wrote product_type_aliases_strict.json: ${items.length} items, types=${new Set(items.map((i) => i.product_type)).size}`);
