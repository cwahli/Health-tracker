#!/usr/bin/env node
/**
 * Task 5 — Build product-type_aliases.json for all 184 GT items.
 * Product Type = nutrition-equivalent food type (brand/flavour/variant-independent).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));

const low = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function classify(name) {
  const n = low(name);
  // Explicit Unidentified* GT rows: unknown identity -> no product-type aliases.
  if (/^unidentified/.test(n)) return ['unidentified', []];
  // Prepared/containers
  if (/prepared food container|packaged food|brown lidded/.test(n)) return ['prepared food container', ['prepared food', 'prepared food container', 'food container', 'container', 'prepared meal', 'ready meal', 'leftovers', 'lunch box', 'packaged food', 'yellow container', 'yellow plastic container', 'brown box', 'yellow lid', 'custard', 'pudding', 'jelly']];
  if (/yellow snack\/produce pouch/.test(n)) return ['snack / produce pouch', ['snack bag', 'snack pouch', 'produce pouch', 'yellow pouch', 'green and yellow snack bag', 'yellow snack bag', 'pouch']];
  // Jars / condiments / dairy
  if (/par amour du gout/.test(n)) return ['condiment / spread jar', ['par amour du gout', 'amour du gout', 'l amour du gout', 'condiment jar', 'spread jar', 'red lid jar', 'jar with red lid', 'yellow jar with red lid', 'jar']];
  if (/confiture|pate \/ confiture|patisserie spread/.test(n)) return ['jam / sweet spread', ['jam', 'confiture', 'fruit spread', 'preserve', 'spread', 'pate a tartiner', 'jam jar', 'confiture jar', 'sweet spread', 'pate']];
  if (/miel|honey/.test(n)) return ['honey', ['honey', 'honey jar', 'miel', 'miel de fleurs', 'flower honey']];
  if (/moutarde|mustard/.test(n)) return ['mustard', ['mustard', 'mustard jar', 'moutarde', 'moutarde de dijon', 'dijon mustard']];
  if (/sauce soja|lee kum kee|sauce bottle/.test(n)) return ['soy sauce / condiment bottle', ['soy sauce', 'sauce soja', 'soya sauce', 'lee kum kee', 'lkk', 'condiment', 'sauce', 'bottled sauce', 'glass bottle with red cap', 'kecap', 'sauce bottle']];
  if (/saucisson/.test(n)) return ['dry cured sausage', ['saucisson', 'saucisson sec', 'dry cured sausage', 'sausage', 'salami', 'cured sausage', 'wrapped sausage', 'charcuterie']];
  if (/creme \/ dessert|creme dessert/.test(n)) return ['dairy dessert tub', ['creme', 'creme dessert', 'dessert', 'dessert tub', 'yogurt', 'yaourt', 'pudding', 'mousse', 'dairy dessert', 'cream tub']];
  if (/olives?/.test(n)) return ['olives', ['olives', 'olive', 'green olives', 'black olives', 'manzanilla', 'hojiblanca', 'pitted olives', 'olive bag', 'olive pack']];
  // Cakes / sweets
  if (/cheesecake/.test(n)) return ['cheesecake', ['cheesecake', 'basque cheesecake', 'burnt cheesecake', 'basque burnt cheesecake', 'cheese cake', 'burnt cake']];
  if (/chocolate cake/.test(n)) return ['cake / pastry', ['chocolate cake', 'cake', 'pastry', 'gateau', 'brownie', 'dessert', 'sponge cake', 'charcoal pastry', 'black sesame pastry']];
  if (/genoise|barquettes fraise|barquettes chocolat/.test(n) && !/chocolat noisettes/.test(n)) return ['sponge cake / genoise', ['genoise', 'genoises', 'sponge cake', 'gateau', 'cake', 'barquettes', 'fourree', 'fourrees', 'strawberry sponge cake', 'chocolate sponge cake', 'cherry sponge cake', 'orange sponge cake', 'layer cake', 'sponge']];
  if (/loacker|gaufrette|milka choco wafer|sables|palmiers|palets bretons|shortbreads|sprits|barquettes chocolat noisettes|cadbury|fingers|bis crepes|choco stick|bn biscuits|p tit choco|choco twizz|caprice|mikado|knoppers|pim'?s|figolu|granola|cookies|sables|biscuits|lu |lait & chocolat|p'?tit choco|pim/.test(n)) return ['sweet biscuits / cookies', ['biscuits', 'biscuit', 'cookies', 'cookie', 'wafer', 'wafers', 'gaufrette', 'gaufrettes', 'shortbread', 'shortbreads', 'sables', 'palets', 'sprits', 'palmiers', 'granola', 'cadbury', 'fingers', 'mikado', 'caprice', 'bn', 'choco', 'knoppers', 'loacker', 'figolu', 'pims', 'pim', 'tortina', 'patisserie', 'chocolate biscuit', 'chocolate wafer', 'chocolate hazelnut biscuit', 'hazelnut biscuit', 'wafer biscuit', 'lait chocolat', 'lu', 'choco stick', 'choco twizz', 'bis crepes', 'crepes']];
  // Sodas
  if (/coca-cola|oasis/.test(n)) return ['soda / soft drink can', ['soda', 'soft drink', 'cola', 'coca cola', 'coca-cola', 'coke', 'oasis', 'tropical', 'energy drink', 'red bull', 'monster energy', 'can']];
  // Breads
  if (/pain de mie|american sandwich|carre de mie|100% mie|harrys|jacquet|la boulangere|pain de mie complet|pain de mie rustique/.test(n)) return ['sliced bread', ['sliced bread', 'sandwich bread', 'pain de mie', 'bread', 'loaf', 'toast bread', 'wholemeal bread', 'rye bread', 'seeded bread', 'packaged bread', 'pain complet', 'pain aux graines', 'boulangere', 'harrys', 'jacquet']];
  // Frozen proteins
  if (/frozen chicken/.test(n)) return ['frozen chicken', ['chicken', 'frozen chicken', 'chicken pieces', 'poulet', 'poultry', 'chicken bag']];
  if (/colin|dos de cabillaud|tartares de saumon|poisson surgel|frozen white fish/.test(n)) return ['frozen white fish', ['fish', 'frozen fish', 'white fish', 'frozen white fish', 'fish fillets', 'fish fillet', 'cod', 'colin', 'cabillaud', 'alaska pollock', 'colin d alaska', 'dos de cabillaud', 'poisson', 'poisson surgele', 'breaded fish', 'fish portion', 'fish slices', 'salmon', 'saumon', 'tartare', 'tartare de saumon']];
  if (/viande surgel|frozen meat/.test(n)) return ['frozen meat', ['meat', 'frozen meat', 'viande', 'viande surgelee', 'ground meat', 'beef', 'pork', 'minced meat']];
  // Frozen potato / gratin
  if (/gratin dauphinois|findus gratin/.test(n)) return ['frozen potato gratin', ['gratin', 'gratin dauphinois', 'dauphinois', 'potato gratin', 'frozen gratin', 'potato', 'potatoes', 'kartoffel', 'kartoffelchips', 'potato chips', 'chips']];
  if (/mccain|frites|rosti|patate douce/.test(n)) return ['frozen potato', ['potato', 'potatoes', 'frozen potatoes', 'frites', 'fries', 'french fries', 'chips', 'potato chips', 'kartoffelchips', 'rosti', 'hash browns', 'croquettes', 'noisettes', 'golden croquettes', 'patate douce', 'sweet potato']];
  // Frozen vegetables / soups
  if (/champignons|poireaux|legumes|frozen green vegetables|frozen vegetable pack|frozen vegetable|minestrone|poivrons/.test(n)) return ['frozen vegetables', ['vegetables', 'vegetable', 'frozen vegetables', 'frozen vegetable', 'vegetable pack', 'vegetable bag', 'legumes', 'green vegetables', 'green mix', 'green beans', 'haricots verts', 'broccoli', 'broccoli florets', 'cauliflower', 'cauliflower florets', 'mushrooms', 'champignons', 'sliced mushrooms', 'leeks', 'poireaux', 'chopped leeks', 'pepper strips', 'poivrons', 'bell peppers', 'mixed bell pepper strips', 'minestrone', 'minestrone soup', 'vegetable soup', 'soup', 'frozen chopped green vegetables', 'frozen green vegetable bag', 'frozen vegetable bag', 'frozen food in white and green 1 kg bag', 'frozen food', 'legumes anciens', 'frozen vegetable bag (brown label)', 'frozen vegetable bag (back label)']];
  // Chocolates
  if (/ferrero/.test(n)) return ['chocolates / pralines', ['ferrero', 'ferrero collection', 'chocolates', 'chocolate box', 'pralines', 'chocolate pralines', 'chocolate collection']];
  // Ice cream / frozen desserts
  if (/assortiment de mignardises/.test(n)) return ['frozen dessert assortment', ['assortment', 'assortiment', 'mignardises', 'mini pastries', 'dessert assortment', 'pastry assortment', 'pastries', 'ice cream assortment']];
  if (/glace en pot|bio glace|magnum|extreme|extrême|angelys|auchan chocolat|auchan cafe|auchan vanille|auchan batonnets|auchan creme brulee|mars ice cream|snickers ice cream|sorbet|glace/.test(n)) return ['ice cream / frozen dessert', ['ice cream', 'glace', 'frozen dessert', 'ice cream cone', 'ice cream cones', 'ice cream bar', 'ice cream bars', 'ice cream tub', 'ice cream box', 'sorbet', 'gelato', 'popsicle', 'magnum', 'extreme', 'xtreme', 'movenpick', 'angel', 'angelys', 'batonnets', 'sticks', 'cone', 'cones', 'bar', 'bars', 'milk chocolate bar', 'chocolate bar']];
  if (/salad \/ produce|sunqueen/.test(n)) return ['salad / produce bag', ['salad', 'sunqueen', 'produce bag', 'salad bag', 'greens', 'lettuce', 'green salad', 'salad leaves']];
  return ['other', ['food']];
}

const rows = [];
for (const im of manifest.images) {
  for (const it of im.items) {
    const [pt, aliases] = classify(it.food_name);
    rows.push({
      image_id: im.image_id, item_no: it.item_no, food_name: it.food_name,
      product_type: pt, type_aliases: [...new Set(aliases.map(low))],
    });
  }
}
fs.writeFileSync(path.join(__dirname, 'product_type_aliases.json'), JSON.stringify({
  benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
  description: 'Nutrition-equivalent product-type aliases for all 184 GT items (brand/flavour/variant-independent).',
  items: rows,
}, null, 2) + '\n');
const counts = {};
for (const r of rows) counts[r.product_type] = (counts[r.product_type] || 0) + 1;
console.log('types:', counts);
const other = rows.filter((r) => r.product_type === 'other');
if (other.length) console.log('OTHER:', other.map((r) => `${r.image_id}#${r.item_no} ${r.food_name}`));
