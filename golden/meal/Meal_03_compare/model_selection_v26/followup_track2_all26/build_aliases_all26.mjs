#!/usr/bin/env node
/**
 * Follow-up to #974 — accepted alias list for ALL 184 GT items across all 26
 * locked Benchmark v2.6 frames (Track 2 oracle crops, identify-only).
 * Automatic normalisation + French→English word translation + curated aliases.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../../../..');
const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';

function strip(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
export function rawNorm(s) {
  return strip(s).replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}
const STOP = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'au', 'aux', 'et', 'and', 'the', 'a', 'an', 'of', 'with', 'in', 'on', 'for', 'x', 'g', 'kg', 'ml', 'pack', 'packs', 'bag', 'bags', 'box', 'boxes', 'bottle', 'jar', 'tub', 'pot', 'tray', 'sachet', 'emballage', 'emballe', 'packaging', 'packaged', 'petit', 'petite', 'small', 'large', 'grand', 'grande']);
export function norm(s) {
  return rawNorm(s).split(' ').filter((t) => t && !STOP.has(t) && !/^\d+$/.test(t)).join(' ');
}
function tokens(s) { return norm(s).split(' ').filter(Boolean); }

const TRANSLATE = {
  moutarde: 'mustard', dijon: 'dijon', confiture: 'jam', couvercle: 'lid', quadrille: 'checkered', rouge: 'red',
  miel: 'honey', fleurs: 'flowers', saucisson: 'sausage', sec: 'dry', pain: 'bread', mie: 'sandwich bread',
  complet: 'wholemeal', seigle: 'rye', graines: 'seeds', avoine: 'oats', bio: 'organic', beurre: 'butter',
  sable: 'shortbread', gaufrette: 'wafer', gaufrettes: 'wafers', fourrees: 'filled', fines: 'thin',
  chocolat: 'chocolate', noir: 'dark', lait: 'milk', fraise: 'strawberry', framboise: 'raspberry',
  cerise: 'cherry', orange: 'orange', praline: 'praline', praliné: 'praline', patisserie: 'patisserie',
  tortina: 'tortina', choco: 'choco', wafer: 'wafer', biscuits: 'biscuits', biscuit: 'biscuit',
  gelee: 'jelly', genoises: 'genoises', genoise: 'genoise', barquettes: 'barquettes', palmiers: 'palmiers',
  nature: 'plain', choco_noisettes: 'chocolate hazelnut', palets: 'palets', bretons: 'breton',
  shortbreads: 'shortbreads', sprits: 'spritz', eggs: 'eggs', oeufs: 'eggs', cheese: 'cheese',
  fromage: 'cheese', yaourt: 'yogurt', yoghurt: 'yogurt', salade: 'salad', legumes: 'vegetables',
  legume: 'vegetable', champignons: 'mushrooms', poireaux: 'leeks', coupes: 'sliced', eminces: 'sliced',
  surgeles: 'frozen', surgele: 'frozen', surgelé: 'frozen', glace: 'ice cream', pot: 'tub',
  vanille: 'vanilla', pistache: 'pistachio', cafe: 'coffee', caramel: 'caramel', amande: 'almond',
  amandes: 'almonds', noisette: 'hazelnut', noisettes: 'hazelnuts', menthe: 'mint', citron: 'lemon',
  sorbet: 'sorbet', batonnets: 'sticks', batonnet: 'stick', assortiment: 'assortment',
  mignardises: 'mignardises', cone: 'cone', cones: 'cones', poisson: 'fish', filets: 'fillets',
  filet: 'fillet', colin: 'cod', alaska: 'alaska', cabillaud: 'cod', saumon: 'salmon', tartares: 'tartare',
  tartare: 'tartare', poulet: 'chicken', boeuf: 'beef', viande: 'meat', porc: 'pork', tranches: 'slices',
  tranche: 'slice', frites: 'fries', rostis: 'rosti', rosti: 'rosti', croquettes: 'croquettes',
  golden: 'golden', patate: 'sweet potato', douce: 'sweet', gratin: 'gratin', dauphinois: 'dauphinois',
  poivrons: 'peppers', laniere: 'strips', lanières: 'strips', minestrone: 'minestrone', minestrone: 'minestrone',
  legumes_anciens: 'ancient vegetables', entieres: 'whole', entières: 'whole', green: 'green',
  mix: 'mix', salad: 'salad', produce: 'produce', prepared: 'prepared', food: 'food', container: 'container',
  yellow: 'yellow', lid: 'lid', basque: 'basque', burnt: 'burnt', cheesecake: 'cheesecake',
  sunqueen: 'sunqueen', pouch: 'pouch', snack: 'snack', brown: 'brown', lidded: 'lidded',
  coca: 'coca', cola: 'cola', gout: 'taste', original: 'original', oasis: 'oasis', tropical: 'tropical',
  chocolate: 'chocolate', cake: 'cake', white: 'white', fish: 'fish', fillets: 'fillets', bulk: 'bulk',
  delhaize: 'delhaize', unidentified: 'unidentified', pack: 'pack', red: 'red', clear: 'clear',
  wrapped: 'wrapped', frosted: 'frosted', dark: 'dark', frozen: 'frozen', smoothie: 'smoothie',
  olive: 'olive', olives: 'olives', green: 'green', black: 'black', pitted: 'pitted',
  migros: 'migros', manzanilla: 'manzanilla', hojiblanca: 'hojiblanca', natural: 'natural',
  lecker: 'lecker', milka: 'milka', lu: 'lu', auchan: 'auchan', harrys: 'harrys', jacquet: 'jacquet',
  boulangere: 'boulangere', mccain: 'mccain', findus: 'findus', saint: 'saint', malo: 'malo',
  magnum: 'magnum', extreme: 'extreme', ferrero: 'ferrero', snickers: 'snickers', mars: 'mars',
  cadbury: 'cadbury', granola: 'granola', knoppers: 'knoppers', caprice: 'caprice', mikado: 'mikado',
  twizz: 'twizz', loacker: 'loacker', figolu: 'figolu', knoppers: 'knoppers', pim: 'pims',
};

const CURATED = {
  // FRG items
  'moutarde de dijon': ['moutarde', 'dijon mustard', 'mustard', 'mustard jar', 'moutarde de dijon'],
  'bocal confiture couvercle quadrille': ['confiture', 'jam', 'jam jar', 'fruit spread', 'preserve', 'checkered lid jam'],
  'pate confiture couvercle rouge': ['confiture', 'jam', 'jam jar', 'fruit spread', 'red lid jam', 'pate a tartiner'],
  'lee kum kee sauce bottle': ['lee kum kee', 'soy sauce', 'sauce soja', 'sauce', 'lee kum kee sauce'],
  'miel de fleurs petit bocal': ['miel', 'honey', 'honey jar', 'flower honey', 'miel de fleurs'],
  'miel de fleurs 500 g': ['miel', 'honey', 'honey jar', 'flower honey', 'miel de fleurs'],
  'saucisson sec emballe': ['saucisson', 'saucisson sec', 'sausage', 'dry cured sausage', 'salami', 'cured sausage'],
  'prepared food container yellow lid': ['prepared food', 'food container', 'yellow lid container', 'deli container', 'leftovers'],
  'prepared food container yellow lid lower': ['prepared food', 'food container', 'yellow lid container', 'deli container', 'leftovers'],
  'basque burnt cheesecake': ['basque cheesecake', 'burnt cheesecake', 'cheesecake', 'cake'],
  'sunqueen salad produce bag': ['sunqueen', 'salad', 'salad bag', 'produce bag', 'greens', 'lettuce'],
  'sauce soja bottle': ['sauce soja', 'soy sauce', 'soya sauce', 'kecap asin', 'sauce'],
  'par amour du gout jar': ['par amour du gout', 'condiment jar', 'sauce jar', 'spread jar', 'red lid jar'],
  'creme dessert tub': ['creme dessert', 'dessert tub', 'creme', 'yogurt', 'dessert', 'pudding'],
  'frozen chicken pieces bulk bag': ['chicken', 'frozen chicken', 'chicken pieces', 'chicken bag', 'poulet'],
  'frozen white fish fillets bulk bag': ['fish fillets', 'white fish', 'frozen fish', 'fish', 'poisson', 'colin'],
  'unidentified frozen bundle': ['frozen bundle', 'frozen pack'],
  'unidentified pale frozen bundle': ['pale frozen bundle', 'frozen bundle', 'frozen pack'],
  'harrys american sandwich nature': ['harrys', 'american sandwich', 'sandwich bread', 'pain de mie', 'harrys american'],
  'harrys american sandwich complet': ['harrys', 'american sandwich complet', 'wholemeal sandwich bread', 'pain de mie', 'harrys american'],
  'auchan pain de mie complet special sandwich': ['auchan', 'pain de mie complet', 'wholemeal sandwich bread', 'pain de mie', 'sandwich bread'],
  'auchan pain de mie complet': ['auchan', 'pain de mie complet', 'wholemeal bread', 'pain de mie'],
  'auchan carre de mie complet': ['auchan', 'carre de mie', 'pain de mie', 'wholemeal bread', 'complete bread'],
  'jacquet classic nature': ['jacquet', 'classic nature', 'pain de mie', 'sandwich bread', 'jacquet bread'],
  'harrys 100 mie purple pack': ['harrys', '100 mie', 'pain de mie', 'sandwich bread', 'purple pack'],
  'unidentified small brioche packs': ['brioche', 'small brioche', 'brioche pack', 'pastry'],
  'granola biscuits eclats chocolat': ['granola', 'biscuits eclats chocolat', 'chocolate chip biscuits', 'granola biscuits', 'cookies'],
  "granola l original lait": ['granola', 'original milk', 'l original lait', 'granola biscuits', 'milk biscuits'],
  'auchan cookies chocolat': ['auchan', 'cookies chocolat', 'chocolate cookies', 'cookies'],
  'granola cookies': ['granola', 'granola cookies', 'cookies', 'biscuits'],
  'unidentified yellow cookie boxes': ['yellow cookie box', 'cookie box', 'cookies', 'biscuits'],
  'mccain noisette': ['mccain', 'noisette', 'potatoes', 'frozen potatoes'],
  'mccain rosti': ['mccain', 'rosti', 'hash browns', 'frozen potatoes'],
  'mccain frites': ['mccain', 'frites', 'french fries', 'fries', 'chips'],
  'findus gratin dauphinois': ['findus', 'gratin dauphinois', 'dauphinois', 'gratin', 'frozen gratin'],
  'unidentified frozen pastry bags': ['frozen pastry', 'pastry bag', 'pastries', 'frozen bag'],
  'harrys rustique seigle et graines': ['harrys', 'rustique seigle', 'rye bread', 'seeded bread', 'harrys rustique'],
  'jacquet pain de mie rustique complet': ['jacquet', 'pain de mie rustique complet', 'rustic wholemeal bread', 'pain de mie', 'jacquet'],
  'la boulangere complet graines': ['la boulangere', 'complet graines', 'wholemeal seeded bread', 'pain complet', 'boulangere'],
  'la boulangere avoine grains': ['la boulangere', 'avoine grains', 'oat seeded bread', 'pain aux graines', 'boulangere'],
  'la boulangere bio complet': ['la boulangere', 'bio complet', 'organic wholemeal bread', 'pain bio', 'boulangere'],
  'la boulangere toustique': ['la boulangere', 'toustique', 'toast bread', 'boulangere'],
  'unidentified burger buns pack': ['burger buns', 'buns', 'pain a burger', 'hamburger buns'],
  'unidentified clear wrapped loaf': ['clear wrapped loaf', 'wrapped loaf', 'bread loaf', 'loaf'],
  'unidentified green pack la boulangere loaf': ['la boulangere', 'green pack', 'loaf', 'boulangere'],
  'cadbury fingers mini': ['cadbury fingers mini', 'cadbury fingers', 'fingers mini', 'cadbury'],
  'cadbury fingers': ['cadbury fingers', 'cadbury', 'fingers', 'chocolate fingers'],
  'bis crepes': ['bis crepes', 'bis', 'crepes', 'wafer crepes'],
  'choco stick': ['choco stick', 'chocolate stick', 'choco sticks'],
  'bn biscuits': ['bn', 'bn biscuits', 'biscuits'],
  'lu p tit choco': ['lu p tit choco', 'lu', 'ptit choco', 'petit choco', 'choco biscuit'],
  'choco twizz lait': ['choco twizz', 'twizz lait', 'milk chocolate biscuit'],
  'caprice': ['caprice', 'caprice biscuit', 'lu caprice'],
  'lu mikado': ['lu mikado', 'mikado', 'lu', 'mikado biscuit'],
  'knoppers family pack': ['knoppers', 'knoppers family', 'knoppers biscuits', 'wafer'],
  'unidentified purple chips packs': ['purple chips', 'chips pack', 'crisps', 'chips'],
  'unidentified cookie chips pack': ['cookie chips', 'chocolate chip cookies', 'cookies', 'biscuits'],
  'magnum mini double caramel': ['magnum mini double caramel', 'magnum mini', 'double caramel', 'magnum'],
  'magnum golden toffee': ['magnum golden toffee', 'golden toffee', 'magnum'],
  'magnum caramel almond waffle': ['magnum caramel almond waffle', 'magnum caramel', 'caramel almond', 'magnum'],
  'auchan chocolat': ['auchan chocolat', 'auchan chocolate', 'chocolate ice cream', 'auchan'],
  'extreme vanille': ['extreme vanille', 'vanilla ice cream', 'extreme'],
  'auchan cafe': ['auchan cafe', 'auchan coffee', 'coffee ice cream', 'auchan'],
  'auchan chocolat pistache': ['auchan chocolat pistache', 'chocolat pistache', 'pistachio chocolate', 'auchan'],
  'extreme peanut caramel': ['extreme peanut caramel', 'peanut caramel', 'extreme'],
  'magnum white chocolate': ['magnum white chocolate', 'magnum white', 'white chocolate magnum', 'magnum'],
  'extreme vanille praline': ['extreme vanille praline', 'vanille praline', 'praline ice cream', 'extreme'],
  'unidentified white box gold m': ['white box gold m', 'gold m box', 'magnum box', 'ice cream box'],
  'l angelys chocolat': ['l angelys chocolat', 'angelys chocolat', 'angelys', 'chocolate ice cream'],
  'l angelys vanille': ['l angelys vanille', 'angelys vanille', 'angelys', 'vanilla ice cream'],
  'ferrero collection': ['ferrero collection', 'ferrero', 'ferrero rocher', 'chocolates', 'pralines'],
  'auchan creme brulee': ['auchan creme brulee', 'creme brulee', 'auchan', 'dessert'],
  'extreme cafe': ['extreme cafe', 'coffee ice cream', 'extreme'],
  'extreme menthe chocolat': ['extreme menthe chocolat', 'menthe chocolat', 'mint chocolate', 'extreme'],
  'magnum mini x10': ['magnum mini x10', 'magnum mini', 'magnum multipack', 'magnum'],
  'auchan vanille chocolat': ['auchan vanille chocolat', 'vanille chocolat', 'vanilla chocolate', 'auchan'],
  // all-26 extra frames
  'migros bio manzanilla green olives': ['migros', 'manzanilla', 'green olives', 'olives'],
  'migros hojiblanca black olives': ['migros', 'hojiblanca', 'black olives', 'olives'],
  'migros pitted black olives': ['migros', 'pitted black olives', 'black olives', 'olives'],
  'yellow snack produce pouch': ['yellow pouch', 'snack pouch', 'produce pouch', 'puree pouch'],
  'coca cola gout original': ['coca cola', 'coca-cola', 'coke', 'cola', 'soda'],
  'oasis tropical': ['oasis', 'oasis tropical', 'tropical soda', 'soda'],
  'packaged food brown lidded box': ['brown box', 'packaged food', 'lidded box', 'food box'],
  'chocolate cake': ['chocolate cake', 'cake', 'gateau chocolat'],
  'frozen white fish fillets bulk bag': ['fish fillets', 'white fish', 'frozen fish', 'fish', 'colin'],
  'delhaize poivrons en lanieres': ['delhaize', 'poivrons', 'pepper strips', 'bell peppers', 'peppers'],
  'unidentified small white red pack': ['small pack', 'white red pack', 'pack'],
  'minestrone surgelato 1 kg': ['minestrone', 'minestrone soup', 'frozen soup', 'vegetable soup'],
  'frozen green vegetables bag': ['green vegetables', 'frozen vegetables', 'vegetables bag'],
  'frozen meat in plastic wrap': ['frozen meat', 'meat', 'ground meat'],
  'unidentified frosted white bag': ['frosted bag', 'white bag', 'frozen bag'],
  'champignons de paris eminces': ['champignons', 'mushrooms', 'sliced mushrooms', 'paris mushrooms'],
  'poireaux coupes': ['poireaux', 'leeks', 'chopped leeks', 'sliced leeks'],
  'legumes surgeles green mix': ['frozen vegetables', 'green mix', 'vegetables', 'legumes'],
  'viande surgelee 1 kg': ['frozen meat', 'meat', 'viande'],
  'viande surgelee 500 g': ['frozen meat', 'meat', 'viande'],
  'legumes anciens entieres bag': ['legumes anciens', 'ancient vegetables', 'frozen vegetables'],
  'frozen vegetable pack 1 kg left': ['frozen vegetables', 'vegetable pack', 'vegetables'],
  'unidentified narrow white green bag': ['narrow bag', 'white green bag', 'frozen bag'],
  'unidentified dark frozen bag': ['dark frozen bag', 'frozen bag', 'frozen vegetables'],
  'unidentified yellow wrapped food': ['yellow wrapped food', 'wrapped food', 'yellow food'],
  'glace en pot couvercle dore': ['ice cream tub', 'ice cream', 'gold lid', 'gelato'],
  'auchan bio glace pot': ['auchan bio', 'ice cream tub', 'organic ice cream', 'ice cream'],
  'auchan assortiment de mignardises': ['auchan', 'assortment', 'mignardises', 'mini pastries', 'dessert assortment'],
  'mars ice cream': ['mars', 'mars ice cream', 'ice cream bar'],
  'snickers ice cream': ['snickers', 'snickers ice cream', 'ice cream bar'],
  'auchan batonnets': ['auchan', 'batonnets', 'ice cream sticks', 'sticks'],
  'extreme sorbet citron framboise': ['extreme', 'sorbet', 'lemon raspberry sorbet', 'sorbet citron framboise'],
  'unidentified extreme blue cone box': ['extreme', 'blue box', 'ice cream cone', 'cone box'],
  'mccain golden croquettes': ['mccain', 'croquettes', 'golden croquettes', 'potato croquettes'],
  'unidentified mccain bag': ['mccain', 'mccain bag', 'potato bag', 'spicy potato'],
  'mccain frites tradition': ['mccain', 'frites tradition', 'french fries', 'fries'],
  'mccain patate douce': ['mccain', 'patate douce', 'sweet potato', 'sweet potato fries'],
  'unidentified frozen potato bags': ['frozen potatoes', 'potato bags', 'frozen bag'],
  'unidentified red white branded bag': ['red white bag', 'branded bag', 'frozen bag'],
  'unidentified breaded bags': ['breaded bag', 'nuggets', 'breaded', 'frozen bag'],
  'findus 4 filets de colin d alaska': ['findus', 'colin d alaska', 'alaska pollock', 'fish fillets', 'filets de colin'],
  'saint malo dos de cabillaud': ['saint malo', 'dos de cabillaud', 'cod fillet', 'cod', 'cabillaud'],
  'findus colin d alaska format familial': ['findus', 'colin d alaska', 'alaska pollock', 'family pack'],
  'auchan 2 tartares de saumon': ['auchan', 'tartare', 'salmon tartare', 'tartares de saumon'],
  'poisson surgele en sachet': ['frozen fish', 'fish bag', 'poisson surgele', 'fish'],
  'poisson surgele portion': ['frozen fish', 'fish portion', 'poisson surgele', 'fish'],
  'unidentified orange breaded tray': ['orange tray', 'breaded tray', 'breaded fish', 'frozen tray'],
  '10 tranches de colin d alaska': ['colin d alaska', 'alaska pollock', 'fish slices', '10 tranches'],
  'jacquet complet seigle': ['jacquet', 'complet seigle', 'wholemeal rye bread', 'pain de mie', 'jacquet'],
  'harrys extra moelleux complet': ['harrys', 'extra moelleux', 'soft wholemeal bread', 'pain de mie', 'harrys'],
  'la boulangere pain de mie': ['la boulangere', 'pain de mie', 'sandwich bread', 'boulangere'],
  'auchan bio pain de mie nature': ['auchan', 'bio pain de mie', 'organic sandwich bread', 'pain de mie'],
  'unidentified green bag': ['green bag', 'green pack', 'bread bag'],
  'unidentified top shelf yellow pack': ['yellow pack', 'yellow bag', 'top shelf pack'],
  'auchan pain de mie complet special sandwich': ['auchan', 'pain de mie complet', 'special sandwich', 'wholemeal sandwich bread'],
  'harrys extra moelleux complet sans sucres ajoutes': ['harrys', 'extra moelleux', 'sans sucres ajoutes', 'no added sugar bread'],
  'jacquet format familial tranches pain de mie complet': ['jacquet', 'format familial', 'pain de mie complet', 'family pack bread'],
  'unidentified clear bread pack': ['clear bread pack', 'bread pack', 'clear bag bread'],
  'loacker patisserie': ['loacker', 'loacker patisserie', 'wafer', 'patisserie'],
  'loacker tortina original': ['loacker', 'tortina', 'tortina original', 'chocolate wafer'],
  'auchan gaufrettes roulees choco noir': ['auchan', 'gaufrettes roulees', 'choco noir', 'dark chocolate wafers'],
  'auchan gaufrettes roulees choco lait': ['auchan', 'gaufrettes roulees', 'choco lait', 'milk chocolate wafers'],
  'auchan gaufrettes fourrees chocolat': ['auchan', 'gaufrettes fourrees', 'chocolate filled wafers', 'wafers'],
  'auchan fines gaufrettes framboise': ['auchan', 'fines gaufrettes', 'framboise', 'raspberry wafers'],
  'auchan praline gaufrettes': ['auchan', 'praline', 'praline wafers', 'gaufrettes'],
  'milka choco wafer': ['milka', 'choco wafer', 'milka wafer', 'wafer'],
  'auchan sables pur beurre framboise': ['auchan', 'sables', 'pur beurre', 'framboise', 'raspberry shortbread'],
  'unidentified choco packs': ['choco packs', 'choco', 'green packs', 'chocolate packs'],
  'auchan genoises chocolat noir fraise': ['auchan', 'genoise', 'chocolat noir fraise', 'chocolate strawberry cake'],
  'auchan genoises chocolat noir orange': ['auchan', 'genoise', 'chocolat noir orange', 'chocolate orange cake'],
  'auchan genoises cerise': ['auchan', 'genoise', 'cerise', 'cherry cake'],
  'auchan bio barquettes fraise': ['auchan', 'bio', 'barquettes', 'fraise', 'strawberry barquettes'],
  'lu lait chocolat': ['lu', 'lait chocolat', 'milk chocolate biscuits', 'lu biscuits'],
  'auchan barquettes fraise': ['auchan', 'barquettes', 'fraise', 'strawberry barquettes'],
  'lu pim s framboise': ['lu', 'pims', 'pim s', 'framboise', 'raspberry pims'],
  'figolu lu': ['figolu', 'lu', 'figolu biscuits', 'fig biscuits'],
  'unidentified genoise fraise box': ['genoise', 'fraise', 'genoise box', 'strawberry cake'],
  'auchan palmiers nature': ['auchan', 'palmiers', 'palmiers nature', 'plain palmiers'],
  'auchan palmiers chocolat au lait': ['auchan', 'palmiers', 'chocolat au lait', 'milk chocolate palmiers'],
  'auchan barquettes chocolat noisettes': ['auchan', 'barquettes', 'chocolat noisettes', 'hazelnut chocolate barquettes'],
  'auchan palets bretons pur beurre': ['auchan', 'palets bretons', 'pur beurre', 'butter biscuits'],
  'auchan shortbreads pur beurre': ['auchan', 'shortbreads', 'pur beurre', 'butter shortbread'],
  'auchan sprits au beurre': ['auchan', 'sprits', 'spritz', 'butter spritz'],
  'unidentified lu style yellow box': ['lu', 'yellow box', 'lu biscuits', 'yellow pack'],
  'unidentified brown red boxes': ['brown red boxes', 'red boxes', 'brown boxes', 'biscuits'],
};

function main() {
  const buf = fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'));
  if (crypto.createHash('sha256').update(buf).digest('hex') !== LOCK_SHA) throw new Error('manifest SHA mismatch');
  const manifest = JSON.parse(buf.toString('utf8'));
  const items = [];
  for (const im of manifest.images) {
    for (const it of im.items) {
      const canonical = norm(it.food_name);
      const aliases = new Set([rawNorm(it.food_name), canonical]);
      // Word-level French→English translation variant.
      const translated = tokens(it.food_name).map((t) => TRANSLATE[t] || t).join(' ');
      if (translated) aliases.add(translated);
      // Name without leading brand (first token) for brand-agnostic matching.
      const tk = tokens(it.food_name);
      if (tk.length > 2) aliases.add(tk.slice(1).join(' '));
      // Curated aliases keyed by normalised name.
      for (const [k, vals] of Object.entries(CURATED)) {
        if (norm(k) === canonical) for (const v of vals) aliases.add(rawNorm(v));
      }
      // Additional translated variants for the curated entries.
      for (const v of [...aliases]) {
        const tv = v.split(' ').map((t) => TRANSLATE[t] || t).join(' ');
        if (tv && tv !== v) aliases.add(tv);
      }
      items.push({
        image_id: im.image_id, item_no: it.item_no, food_name: it.food_name,
        canonical, notes: it.notes || '', box_2d: it.box_2d,
        aliases: [...aliases].map((a) => a.trim()).filter((a) => a.length >= 3),
      });
    }
  }
  fs.writeFileSync(path.join(__dirname, 'aliases_all26.json'), JSON.stringify({
    benchmark_sha256: LOCK_SHA, total_gt_items: items.length,
    note: 'All 26 locked v2.6 frames; French/English/brand/product aliases declared before Track 2 run.',
    items,
  }, null, 2) + '\n');
  console.log(`wrote aliases_all26.json: ${items.length} items, total aliases ${items.reduce((s, i) => s + i.aliases.length, 0)}`);
}
main();
