#!/usr/bin/env node
/**
 * Contract #934 / #974 — accepted-alias list for the locked v2.6 model
 * selection benchmark. Written BEFORE any scored call (§9).
 *
 * Every GT item across the 10 benchmark frames gets a normalised canonical
 * name plus curated French + English + brand/product aliases. Model predictions
 * are matched to a GT item if the predicted name matches ANY accepted alias.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../../..');
const MANIFEST = path.join(ROOT, '.cache/live-compare/benchmark-v26/benchmark_manifest.json');
const OUT = path.join(__dirname, 'aliases.json');
const FRAMES = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11'];
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';

export function normalise(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b\d+\b/g, ' ')
    .replace(/\b(?:pack|packaging|bottle|jar|bocal|pot|tub|bag|sachet|box|boite|emballe|emballage|de|du|des|la|le|les|au|aux|et|and|the|x|g|kg|ml|piece|pieces|small|petit|petite|grand|grande|frozen|surgele|curly|tranches)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Curated French/English/brand/product aliases keyed by canonical GT phrase.
const CURATED = {
  'moutarde de dijon': ['moutarde', 'moutarde de dijon', 'dijon mustard', 'mustard jar', 'mustard'],
  'bocal confiture couvercle quadrille': ['confiture', 'jam', 'jam jar', 'confiture jar', 'fruit spread', 'preserve', 'checkered lid jam'],
  'pate confiture couvercle rouge': ['confiture', 'jam', 'jam jar', 'confiture jar', 'fruit spread', 'red lid jam', 'pate a tartiner'],
  'lee kum kee sauce bottle': ['lee kum kee', 'soy sauce', 'sauce soja', 'sauce', 'lee kum kee sauce'],
  'miel de fleurs petit bocal': ['miel', 'honey', 'honey jar', 'miel de fleurs', 'flower honey'],
  'miel de fleurs 500 g': ['miel', 'miel de fleurs', 'honey', 'flower honey', 'honey jar'],
  'saucisson sec emballe': ['saucisson', 'saucisson sec', 'sausage', 'dry cured sausage', 'salami', 'charcuterie'],
  'prepared food container yellow lid': ['prepared food', 'ready meal', 'yellow lid container', 'deli container', 'food container'],
  'basque burnt cheesecake': ['basque cheesecake', 'burnt cheesecake', 'cheesecake', 'gateau', 'cake'],
  'sunqueen salad produce bag': ['sunqueen', 'salad', 'salad bag', 'produce bag', 'greens', 'lettuce'],
  'sauce soja bottle': ['sauce soja', 'soy sauce', 'soya sauce', 'kecap asin', 'sauce'],
  'par amour du gout jar': ['par amour du gout', 'jar', 'condiment jar', 'sauce jar', 'spread jar'],
  'creme dessert tub': ['creme dessert', 'dessert tub', 'creme', 'yogurt', 'dessert', 'pudding'],
  'frozen chicken pieces bulk bag': ['chicken', 'frozen chicken', 'chicken pieces', 'chicken bag', 'poulet'],
  'frozen white fish fillets bulk bag': ['fish fillets', 'white fish', 'frozen fish', 'fish', 'poisson', 'colin'],
  'unidentified frozen bundle': ['frozen bundle', 'frozen pack', 'unidentified frozen'],
  'unidentified pale frozen bundle': ['pale frozen bundle', 'frozen bundle', 'unidentified frozen'],
  'harrys american sandwich nature': ['harrys', 'american sandwich', 'sandwich bread', 'pain de mie', 'harrys american'],
  'auchan pain de mie complet special sandwich': ['auchan', 'pain de mie complet', 'wholemeal sandwich bread', 'pain de mie', 'sandwich bread'],
  'auchan carre de mie complet': ['auchan', 'carre de mie', 'pain de mie', 'wholemeal bread', 'complete bread'],
  'jacquet classic nature': ['jacquet', 'classic nature', 'pain de mie', 'sandwich bread', 'jacquet bread'],
  'harrys 100 mie purple pack': ['harrys', '100 mie', 'pain de mie', 'sandwich bread', 'purple pack'],
  'unidentified small brioche packs': ['brioche', 'small brioche', 'brioche pack', 'pastry'],
  'granola biscuits eclats chocolat': ['granola', 'biscuits eclats chocolat', 'chocolate chip biscuits', 'granola biscuits', 'cookies'],
  "granola l original lait": ['granola', 'original milk', 'l original lait', 'granola biscuits', 'milk biscuits'],
  'auchan cookies chocolat': ['auchan', 'cookies chocolat', 'chocolate cookies', 'cookies'],
  'granola cookies': ['granola', 'granola cookies', 'cookies', 'biscuits'],
  'unidentified yellow cookie boxes': ['yellow cookie box', 'cookie box', 'cookies', 'biscuits'],
  'mccain noisette': ['mccain', 'noisette', 'potatoes', 'frites', 'frozen potatoes'],
  'mccain rosti': ['mccain', 'rosti', 'hash browns', 'frozen potatoes'],
  'mccain frites': ['mccain', 'frites', 'french fries', 'fries', 'chips'],
  'findus gratin dauphinois': ['findus', 'gratin dauphinois', 'dauphinois', 'gratin', 'frozen gratin'],
  'unidentified frozen pastry bags': ['frozen pastry', 'pastry bag', 'pastries', 'frozen bag'],
  'harrys rustique seigle et grains': ['harrys', 'rustique seigle', 'rye bread', 'seeded bread', 'rustique', 'harrys rustique'],
  'jacquet pain de mie rustique complet': ['jacquet', 'pain de mie rustique complet', 'rustic wholemeal bread', 'pain de mie', 'jacquet'],
  'la boulangere complet grains': ['la boulangere', 'complet grains', 'wholemeal seeded bread', 'pain complet', 'boulangere'],
  'la boulangere avoine grains': ['la boulangere', 'avoine grains', 'oat seeded bread', 'pain aux graines', 'boulangere'],
  'la boulangere bio complet': ['la boulangere', 'bio complet', 'organic wholemeal bread', 'pain bio', 'boulangere'],
  'la boulangere toustique': ['la boulangere', 'toustique', 'toast bread', 'boulangere'],
  'unidentified burger buns pack': ['burger buns', 'buns', 'pain a burger', 'hamburger buns'],
  'unidentified clear wrapped loaf': ['clear wrapped loaf', 'wrapped loaf', 'bread loaf', 'pain', 'loaf'],
  'unidentified green pack la boulangere loaf': ['la boulangere', 'green pack', 'loaf', 'pain', 'boulangere'],
  'cadbury fingers mini': ['cadbury fingers mini', 'cadbury fingers', 'fingers mini', 'cadbury', 'biscuit fingers'],
  'cadbury fingers': ['cadbury fingers', 'cadbury', 'fingers', 'chocolate fingers'],
  'bis crepes': ['bis crepes', 'bis', 'crepes', 'wafer crepes'],
  'choco stick': ['choco stick', 'chocolate stick', 'stick chocolate', 'choco sticks'],
  'bn biscuits': ['bn', 'bn biscuits', 'biscuits', 'biscuit'],
  "lu p tit choco": ['lu p tit choco', 'lu', 'ptit choco', 'petit choco', 'choco biscuit'],
  'choco twizz lait': ['choco twizz', 'twizz lait', 'milk chocolate biscuit', 'choco twizz lait'],
  'caprice': ['caprice', 'caprice biscuit', 'lu caprice'],
  'lu mikado': ['lu mikado', 'mikado', 'lu', 'mikado biscuit'],
  'knoppers family pack': ['knoppers', 'knoppers family', 'knoppers biscuits', 'wafer'],
  'unidentified purple chips packs': ['purple chips', 'chips pack', 'crisps', 'chips'],
  'unidentified cookie chips pack': ['cookie chips', 'chocolate chip cookies', 'cookies', 'biscuits'],
  'magnum mini double caramel': ['magnum mini double caramel', 'magnum mini', 'double caramel', 'magnum', 'ice cream'],
  'magnum golden toffee': ['magnum golden toffee', 'golden toffee', 'magnum', 'ice cream'],
  'magnum caramel almond waffle': ['magnum caramel almond waffle', 'magnum caramel', 'caramel almond', 'magnum', 'ice cream'],
  'auchan chocolat': ['auchan chocolat', 'auchan chocolate', 'chocolate ice cream', 'auchan', 'ice cream'],
  'extr me vanille': ['extr me vanille', 'extreme vanille', 'vanilla ice cream', 'extr me', 'ice cream'],
  'auchan cafe': ['auchan cafe', 'auchan coffee', 'coffee ice cream', 'auchan', 'ice cream'],
  'auchan chocolat pistache': ['auchan chocolat pistache', 'chocolat pistache', 'pistachio chocolate', 'auchan', 'ice cream'],
  'extr me peanut caramel': ['extr me peanut caramel', 'extreme peanut', 'peanut caramel', 'extr me', 'ice cream'],
  'magnum white chocolate': ['magnum white chocolate', 'magnum white', 'white chocolate magnum', 'magnum', 'ice cream'],
  'extr me vanille praline': ['extr me vanille praline', 'vanille praline', 'praline ice cream', 'extr me', 'ice cream'],
  'unidentified white box gold m': ['white box gold m', 'gold m box', 'magnum box', 'ice cream box'],
  "l angelys chocolat": ['l angelys chocolat', 'angelys chocolat', 'angelys', 'chocolate ice cream', 'ice cream'],
  'l angelys vanille': ['l angelys vanille', 'angelys vanille', 'angelys', 'vanilla ice cream', 'ice cream'],
  'ferrero collection': ['ferrero collection', 'ferrero', 'ferrero rocher', 'chocolates', 'pralines'],
  'auchan creme brulee': ['auchan creme brulee', 'creme brulee', 'auchan', 'dessert', 'ice cream'],
  'extr me cafe': ['extr me cafe', 'extreme cafe', 'coffee ice cream', 'extr me', 'ice cream'],
  'extr me menthe chocolat': ['extr me menthe chocolat', 'menthe chocolat', 'mint chocolate', 'extr me', 'ice cream'],
  'magnum mini x10': ['magnum mini x10', 'magnum mini', 'magnum multipack', 'magnum', 'ice cream'],
  'auchan vanille chocolat': ['auchan vanille chocolat', 'vanille chocolat', 'vanilla chocolate', 'auchan', 'ice cream'],
};

function main() {
  const buf = fs.readFileSync(MANIFEST);
  if (crypto.createHash('sha256').update(buf).digest('hex') !== LOCK_SHA) throw new Error('manifest SHA mismatch');
  const manifest = JSON.parse(buf.toString('utf8'));
  const items = [];
  for (const id of FRAMES) {
    const im = manifest.images.find((x) => x.image_id === id);
    if (!im) throw new Error(`missing frame ${id}`);
    for (const it of im.items) {
      const canonical = normalise(it.food_name);
      const aliases = new Set([canonical]);
      for (const [curatedKey, vals] of Object.entries(CURATED)) {
        if (normalise(curatedKey) === canonical) for (const a of vals) aliases.add(normalise(a));
      }
      // Always keep the raw name normalised (without alias stripping) too.
      aliases.add(String(it.food_name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim());
      items.push({
        image_id: id,
        item_no: it.item_no,
        food_name: it.food_name,
        canonical,
        aliases: [...aliases].filter(Boolean),
      });
    }
  }
  const out = {
    benchmark_sha256: LOCK_SHA,
    frames: FRAMES,
    total_gt_items: items.length,
    note: 'Accepted French + English + brand/product aliases for every GT item in the 10 frames; declared BEFORE scoring.',
    items,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`wrote aliases.json: ${items.length} GT items, ${items.filter((i) => i.aliases.length > 1).length} with curated variants`);
}
main();
