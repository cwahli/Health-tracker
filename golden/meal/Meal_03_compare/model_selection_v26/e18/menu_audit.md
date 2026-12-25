# Menu Audit — Pipeline v0 (`menu` single-pass `1280px`, Vercel `deepseek-v4.1-flash-1214`)

## Exact Matching Rule
- Normalization (`norm(s)`): lowercase, trim, strip punctuation (Latin regex), collapse whitespace.
- Match (`dishMatch(pred, gt)`): `p === g` OR `p.includes(g)` OR `g.includes(p)` OR (`hit / |tg| >= 0.60` AND `hit / min(|tp|, |tg|) >= 0.60`) on tokens with length ≥ 2.
- Assignment: 1-to-1 greedy match in GT order (each prediction can match at most one GT dish).

## Summary Table
| Menu | File | GT | Preds | Hits | Literal Recall | Literal Precision | Hallucinated | Notes |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `MENU_S3_P1` | `set3_restaurant_menu_page1.jpg` | 40 | 40 | 40 | 100.00% | 100.00% | **0** | All matched 1:1 |
| `MENU_S3_P2` | `set3_restaurant_menu_page2.jpg` | 57 | 60 | 57 | 100.00% | 95.00% | **0** | 0 cut-off GT; 3 unmatched (0 hallucinated) |
| `MENU_S4_BEV` | `set4_juice_and_beverage_list.jpg` | 30 | 29 | 28 | 93.33% | 96.55% | **0** | 2 cut-off GT; 1 unmatched (0 hallucinated) |
| `MENU_S5_BANNER` | `set5_restaurant_banner_menu.jpg` | 56 | 58 | 55 | 98.21% | 94.83% | **0** | 1 cut-off GT; 3 unmatched (0 hallucinated) |
| **Total** | — | **183** | **187** | **180** | **98.36%** | **96.26%** | **0** | Effective visual precision: **185/187 = 98.93%** (incl. 1 damaged-OCR item) |

## `poster_01.jpg` (`1280×848`, Outdoor Taiwanese Lamb Hotpot Wall Menu + Story Poster)
- **Router (`384px`) previously misclassified `poster_01.jpg` as `menu`.**
- **Single-pass `1280px` (`max_tokens=4096`):** **FAILED** — `valid_json=false`, `output_tokens=4096`, `latency_ms=15138`, error=`no JSON object` (Traditional Chinese repetition loop: `清蒸羊睪/羊睾丸/羊鞭/羊寶/羊蛋`).
- **E18 tiled (`2×2 @ 1024px`):** `4/4` valid JSON, `2214 ms` parallel, **63 raw CJK dish entries** (`t11=37`, `t12=23`, `t21=0`, `t22=3`).
- **CRITICAL BASELINE BUG EXPOSED (recorded, NOT patched before v2.7 freeze):** `dedupeItems()` in `e18/run_e18.mjs` relies on Latin-only `norm()`, which strips CJK characters to `""` and collapsed **63 raw tile items → 1 merged item** (`羊肉涮涮鍋（...）`). Fix queued for post-v2.7 baseline (`Unicode \p{L}\p{N}` regex).

## Unmatched Predictions Visual QA (All 7 Across All 4 Menus)
| Menu | Pred | Classification | Visual Verification |
|---|---|---|---|
| `MENU_S3_P2` | `BUBUR AYAM` | `real_menu_item_not_in_gt` | Printed in bottom-right MENU TAMBAHAN box (RP.15.000) |
| `MENU_S3_P2` | `BUBUR SUM SUM/KETAN HITAM/KACANG` | `real_menu_item_not_in_gt` | Printed in bottom-right MENU TAMBAHAN box |
| `MENU_S3_P2` | `NASI AYAM KONG THAI/KOLANG KALING` | `real_item_partial_ocr_error_not_in_gt` | Bottom-right damaged laminate: actually reads HIJAU/SINGKONG THAI/KOLANG KALING (prefix misread, real item not in GT) |
| `MENU_S4_BEV` | `ES JERUK` | `real_duplicate_menu_item_not_in_gt` | ES JERUK appears TWICE on the board (row 3 far-left and row 4 far-right) |
| `MENU_S5_BANNER` | `NASI GORENG AYAM` | `real_menu_item_not_in_gt` | Printed at bottom of top-right ANEKA NASI GORENG column |
| `MENU_S5_BANNER` | `CUMI GORENG TEPUNG` | `split_wrapped_line` | Bottom-right ANEKA SEAFOOD lists CUMI GORENG TEPUNG + NASI and a second line; paired with ASAM MANIS + NASI |
| `MENU_S5_BANNER` | `ASAM MANIS + NASI` | `split_wrapped_line` | Wrapped continuation line in bottom-right ANEKA SEAFOOD column |

## Missed GT Items (All 3 Across All 4 Menus)
| Menu | GT Item | Reason |
|---|---|---|
| `MENU_S4_BEV` | `Unidentified drink (label cut off, bottom-left)` | cut_off_or_unlabelled_in_photo |
| `MENU_S4_BEV` | `Unidentified drink (label cut off, bottom-left 2)` | cut_off_or_unlabelled_in_photo |
| `MENU_S5_BANNER` | `RUJAK MANGGA MUDA (partly visible)` | cut_off_or_unlabelled_in_photo |

## Full Predicted vs GT Pairs (`set5_restaurant_banner_menu.jpg` & All Other Menus)

### `MENU_S3_P1` (`set3_restaurant_menu_page1.jpg`) — 40/40 matched, 40 preds, `2530 ms`
| # | GT Dish | Predicted | Rule |
|---:|---|---|---|
| 1 | KERUPUK MIE + BUMBU KACANG | KERUPUK MIE + BUMBU KACANG | `exact` |
| 2 | ASINAN BUAH BOGOR | ASINAN BUAH BOGOR | `exact` |
| 3 | ASINAN SAYUR RUJAK PENGANTIN | ASINAN SAYUR RUJAK PENGANTIN | `exact` |
| 4 | SATE USUS | SATE USUS | `exact` |
| 5 | SATE ATI-AMPLA | SATE ATI-AMPLA | `exact` |
| 6 | SATE KULIT | SATE KULIT | `exact` |
| 7 | PAKET BURUNG PUYUH (NASI + BURUNG PUYUH + SAYUR ASEM + TEMPE + TAHU) | PAKET BURUNG PUYUH | `substring` |
| 8 | PAKET UDUK BURUNG PUYUH (NASI UDUK + BURUNG PUYUH + SAYUR ASEM + TEMPE + TAHU) | PAKET UDUK BURUNG PUYUH | `substring` |
| 9 | PAKET AYAM (NASI + AYAM GORENG/BAKAR + SAYUR ASEM + TAHU + TEMPE) | PAKET AYAM | `substring` |
| 10 | PAKET UDUK AYAM (NASI UDUK + AYAM GORENG/BAKAR + SAYUR ASEM + TAHU + TEMPE) | PAKET UDUK AYAM | `substring` |
| 11 | PAKET EMPAL (NASI + DAGING EMPAL + SAYUR ASEM + TAHU + TEMPE) | PAKET EMPAL | `substring` |
| 12 | PAKET UDUK EMPAL (NASI UDUK + DAGING EMPAL + SAYUR ASEM + TAHU) | PAKET UDUK EMPAL | `substring` |
| 13 | PAKET BEBEK (NASI + BEBEK GORENG + SAYUR ASEM + TAHU + TEMPE) | PAKET BEBEK | `substring` |
| 14 | PAKET UDUK BEBEK (NASI UDUK + BEBEK GORENG + SAYUR ASEM + TAHU + TEMPE) | PAKET UDUK BEBEK | `substring` |
| 15 | PAKET LELE (NASI + LELE GORENG 2 PCS + SAYUR ASEM + TAHU + TEMPE) | PAKET LELE | `substring` |
| 16 | PAKET UDUK LELE (NASI UDUK + LELE GORENG 2 PCS + SAYUR ASEM + TAHU + TEMPE) | PAKET UDUK LELE | `substring` |
| 17 | PAKET KEMBUNG (NASI + IKAN KEMBUNG + SAYUR ASEM + TAHU + TEMPE) | PAKET KEMBUNG | `substring` |
| 18 | PAKET UDUK KEMBUNG (NASI UDUK + IKAN KEMBUNG + SAYUR ASEM + TAHU + TEMPE) | PAKET UDUK KEMBUNG | `substring` |
| 19 | PAKET MUJAIR (NASI + IKAN MUJAIR GORENG + SAYUR ASEM + TAHU + TEMPE) | PAKET MUJAIR | `substring` |
| 20 | PAKET UDUK MUJAIR (NASI UDUK + IKAN MUJAIR GORENG + SAYUR ASEM + TAHU + TEMPE) | PAKET UDUK MUJAIR | `substring` |
| 21 | PAKET NILA (NASI + IKAN NILA GORENG + SAYUR ASEM + TAHU + TEMPE) | PAKET NILA | `substring` |
| 22 | PAKET UDUK NILA (NASI UDUK + IKAN NILA GORENG + SAYUR ASEM + TAHU + TEMPE) | PAKET UDUK NILA | `substring` |
| 23 | PENCOK KACANG | PENCOK KACANG | `exact` |
| 24 | PENCOK KACANG+KETIMUN | PENCOK KACANG+KETIMUN | `exact` |
| 25 | AYAM GORENG CABE KERING | AYAM GORENG CABE KERING | `exact` |
| 26 | PENCOK CEKER | PENCOK CEKER | `exact` |
| 27 | PENCOK TAHU/TEMPE /PORSI (ISI 3) | PENCOK TAHU/TEMPE /PORSI (ISI 3) | `exact` |
| 28 | AYAM GEPREK SELERA PEDAS | AYAM GEPREK SELERA PEDAS | `exact` |
| 29 | PENCOK KEPALA/PORSI (ISI 3) | PENCOK KEPALA/PORSI (ISI 3) | `exact` |
| 30 | PENCOK KULIT/PORSI | PENCOK KULIT/PORSI | `exact` |
| 31 | PENCOK AMPLA/USUS/ATI | PENCOK AMPLA/USUS/ATI | `exact` |
| 32 | KAREDOK ALA PENCOK 89 | KAREDOK ALA PENCOK 89 | `exact` |
| 33 | PENCOK AYAM GORENG/BAKAR (SAMBAL PENCOK/BAKAR) | PENCOK AYAM GORENG/BAKAR | `substring` |
| 34 | PENCOK DAGING EMPAL (SAMBAL PENCOK/BAKAR) | PENCOK DAGING EMPAL | `substring` |
| 35 | PENCOK IKAN NILA GORENG (SAMBAL PENCOK/BAKAR) | PENCOK IKAN NILA GORENG | `substring` |
| 36 | PENCOK IKAN MUJAIR GORENG (SAMBAL PENCOK/BAKAR) | PENCOK IKAN MUJAIR GORENG | `substring` |
| 37 | PENCOK LELE GORENG (2 PCS) (SAMBAL PENCOK/BAKAR) | PENCOK LELE GORENG( 2 PCS) | `substring` |
| 38 | PENCOK IKAN KEMBUNG (SAMBAL PENCOK/BAKAR) | PENCOK IKAN KEMBUNG | `substring` |
| 39 | PENCOK BEBEK GORENG PRESTO (SAMBAL PENCOK/BAKAR) | PENCOK BEBEK GORENG PRESTO | `substring` |
| 40 | PENCOK BURUNG PUYUH (SAMBAL PENCOK/BAKAR) | PENCOK BURUNG PUYUH | `substring` |

### `MENU_S3_P2` (`set3_restaurant_menu_page2.jpg`) — 57/57 matched, 60 preds, `4477 ms`
| # | GT Dish | Predicted | Rule |
|---:|---|---|---|
| 1 | JENGKOL PENCOK/PORSI | JENGKOL PENCOK/PORSI | `exact` |
| 2 | JENGKOL BALADO/PORSI | JENGKOL BALADO/PORSI | `exact` |
| 3 | JENGKOL SEMUR/PORSI | JENGKOL SEMUR/PORSI | `exact` |
| 4 | JENGKOL GORENG/PORSI | JENGKOL GORENG/PORSI | `exact` |
| 5 | SATE TAICHAN JUARA (SELERA PEDAS)/PORSI | SATE TAICHAN JUARA (SELERA PEDAS)/PORSI | `exact` |
| 6 | TUMIS KANGKUNG/CAH TERASI | TUMIS KANGKUNG/CAH TERASI | `exact` |
| 7 | TUMIS CAISIM | TUMIS CAISIM | `exact` |
| 8 | TUMIS GENJER ALA PENCOK '89 | TUMIS GENJER ALA PENCOK '89 | `exact` |
| 9 | TUMIS SAWI PUTIH | TUMIS SAWI PUTIH | `exact` |
| 10 | TUMIS SAWI PUTIH + TELOR | TUMIS SAWI PUTIH + TELOR | `exact` |
| 11 | TUMIS TOGE | TUMIS TOGE | `exact` |
| 12 | TUMIS TOGE + IKAN ASIN | TUMIS TOGE + IKAN ASIN | `exact` |
| 13 | TUMIS ONCOM | TUMIS ONCOM | `exact` |
| 14 | TUMIS UDANG BALADO | TUMIS UDANG BALADO | `exact` |
| 15 | TUMIS UDANG + PETE BUMBU BALADO | TUMIS UDANG + PETE BUMBU BALADO | `exact` |
| 16 | TUMIS CUMI BALADO | TUMIS CUMI BALADO | `exact` |
| 17 | TUMIS CUMI + PETE BUMBU BALADO | TUMIS CUMI + PETE BUMBU BALADO | `exact` |
| 18 | TUMIS PEDA | TUMIS PEDA | `exact` |
| 19 | TUMIS PEDA + PETE | TUMIS PEDA + PETE | `exact` |
| 20 | TUMIS CUE | TUMIS CUE | `exact` |
| 21 | TUMIS CUE + PETE | TUMIS CUE + PETE | `exact` |
| 22 | SOP AYAM KAMPUNG / DAGING SAPI | SOP AYAM KAMPUNG / DAGING SAPI | `exact` |
| 23 | SOTO BETAWI DAGING SAPI / AYAM KAMPUNG | SOTO BETAWI DAGING SAPI / AYAM KAMPUNG | `exact` |
| 24 | SAYUR SOP CEKER | SAYUR SOP CEKER | `exact` |
| 25 | SAYUR ASEM | SAYUR ASEM | `exact` |
| 26 | RUJAK KANGKUNG/PLECING KANGKUNG | RUJAK KANGKUNG/PLECING KANGKUNG | `exact` |
| 27 | KANGKUNG REBUS | KANGKUNG REBUS | `exact` |
| 28 | LALAPAN REBUS (LABU+KANGKUNG+KCG PJG) | LALAPAN REBUS (LABU+KANGKUNG+KCG PJG) | `exact` |
| 29 | TERONG BALADO | TERONG BALADO | `exact` |
| 30 | KOL GORENG | KOL GORENG | `exact` |
| 31 | TAHU ACAK (SELERA PEDAS BY REQUEST) | TAHU ACAK (SELERA PEDAS BY REQUEST) | `exact` |
| 32 | PEPES TAHU | PEPES TAHU | `exact` |
| 33 | PEPES PEDA MIX PETE | PEPES PEDA MIX PETĒ | `token_overlap_0.75` |
| 34 | PETE GORENG/BAKAR/MENTAH | PETE GORENG/BAKAR/MENTAH | `exact` |
| 35 | TELUR DADAR | TELUR DADAR | `exact` |
| 36 | CUMI ASIN GORENG | CUMI ASIN GORENG | `exact` |
| 37 | IKAN ASIN PEDA CABE PENCOK | IKAN ASIN PEDA CABE PENCOK | `exact` |
| 38 | IKAN TERI JENGKI SAMBAL PENCOK | IKAN TERI JENGKI SAMBAL PENCOK | `exact` |
| 39 | IKAN ASIN SEPAT | IKAN ASIN SEPAT | `exact` |
| 40 | IKAN ASIN JAMBAL | IKAN ASIN JAMBAL | `exact` |
| 41 | IKAN ASIN GABUS | IKAN ASIN GABUS | `exact` |
| 42 | NASI PUTIH | NASI PUTIH | `exact` |
| 43 | NASI UDUK | NASI UDUK | `exact` |
| 44 | NASI BAKAR CAKALANG | NASI BAKAR CAKALANG | `exact` |
| 45 | NASI BAKAR AYAM + TERI MEDAN | NASI BAKAR AYAM + TERI MEDAN | `exact` |
| 46 | NASI BAKAR AYAM CUMI CABE IJO | NASI BAKAR AYAM CUMI CABE IJO | `exact` |
| 47 | NASI GORENG AYAM (PEDAS BY REQUEST) | NASI GORENG AYAM (PEDAS BY REQUEST) | `exact` |
| 48 | NASI GORENG IKAN ASIN (BY REQUEST) | NASI GORENG IKAN ASIN (BY REQUEST) | `exact` |
| 49 | NASI GORENG PETE (BY REQUEST) | NASI GORENG PETE (BY REQUEST) | `exact` |
| 50 | NASI GORENG ATI/AMPIA (BY REQUEST) | NASI GORENG ATI/AMPLA (BY REQUEST) | `token_overlap_0.83` |
| 51 | NASI GORENG ALA PENCOK 89 (BY REQUEST) | NASI GORENG ALA PENCOK 89 (BY REQUEST) | `exact` |
| 52 | SEBLAK COMPLETE | SEBLAK COMPLETE | `exact` |
| 53 | SEBLAK CEKER | SEBLAK CEKER | `exact` |
| 54 | SEBLAK SEA FOOD | SEBLAK SEA FOOD | `exact` |
| 55 | MIE AYAM ORIGINAL | MIE AYAM ORIGINAL | `exact` |
| 56 | SEBLAK COBEK VIRAL | SEBLAK PETE VIRAL | `token_overlap_0.67` |
| 57 | MIE AYAM/CEKER/BAKSO/PANGSIT | MIE AYAM/CEKER/BAKSO/PANGSIT | `exact` |

### `MENU_S4_BEV` (`set4_juice_and_beverage_list.jpg`) — 28/30 matched, 29 preds, `2264 ms`
| # | GT Dish | Predicted | Rule |
|---:|---|---|---|
| 1 | ES LECI JELLY | ES LECI JELLY | `exact` |
| 2 | ES BANGO AGER ITEM | ES BANGO AGER ITEM | `exact` |
| 3 | ES MOCTAIL RENBOW | ES MOCTAL RENBOW | `token_overlap_0.67` |
| 4 | ES TEH MANIS | ES TEH MANIS | `exact` |
| 5 | WEDANG JAHE | WEDANG JAHE | `exact` |
| 6 | KOPI | KOPI | `exact` |
| 7 | JUS ALPUKAT | JUS ALPUKAT | `exact` |
| 8 | JUS MELON | JUS MELON | `exact` |
| 9 | ES LECI YAKULT | ES LECI YAKULT | `exact` |
| 10 | ES LECI KELAPA | ES LECI KELAPA | `exact` |
| 11 | ES NIPIS JELY SELASIH | ES NIPIS JELY SELASIH | `exact` |
| 12 | ES LEMON JELY SELASIH | ES LEMON JELY SELASIH | `exact` |
| 13 | ES KUWUT BALI | ES KUWUT BALI | `exact` |
| 14 | ES KUWUT NANAS | ES KUWUT NANAS | `exact` |
| 15 | ES VIRGIN MOJITO | ES VIRGIN MOJITO | `exact` |
| 16 | ES JERUK | ES JERUK | `exact` |
| 17 | ES KELAPA MUDA | ES KELAPA MUDA | `exact` |
| 18 | ES JERUK KELAPA | ES JERUK KELAPA | `exact` |
| 19 | ES CAMPUR | ES CAMPUR | `exact` |
| 20 | ES ALPUKAT KOCOK | ES ALPUKAT KOCOK | `exact` |
| 21 | ES TELER ALPUKAT | ES TELER ALPUKAT | `exact` |
| 22 | ES TELER DURIAN | ES TELER DURIAN | `exact` |
| 23 | SOP BUAH | SOP BUAH | `exact` |
| 24 | JUS MANGGA | JUS MANGGA | `exact` |
| 25 | JUS DURIAN | JUS DURIAN | `exact` |
| 26 | JUS KEDONDONG | JUS KEDONDONG | `exact` |
| 27 | JUS SIRSAK | JUS SIRSAK | `exact` |
| 28 | JUS PISANG | JUS PISANG | `exact` |

### `MENU_S5_BANNER` (`set5_restaurant_banner_menu.jpg`) — 55/56 matched, 58 preds, `7380 ms`
| # | GT Dish | Predicted | Rule |
|---:|---|---|---|
| 1 | NILA BAKAR / GR + NASI | NILA BAKAR / GR + NASI | `exact` |
| 2 | BAWAL BAKAR / GR + NASI | BAWAL BAKAR / GR + NASI | `exact` |
| 3 | BANDENG BAKAR / GR + NASI | BANDENG BAKAR / GR + NASI | `exact` |
| 4 | TONGKOL BAKAR / GR + NASI | TONGKOL BAKAR / GR + NASI | `exact` |
| 5 | CUE BAKAR / GR + NASI | CUE BAKAR / GR + NASI | `exact` |
| 6 | GURAME BAKAR / GORENG + NASI | GURAME BAKAR / GORENG + NASI | `exact` |
| 7 | GURAME ASAM MANIS + NASI | GURAME ASAM MANIS + NASI | `exact` |
| 8 | GURAME VILET ASAM MANIS + NASI | GURAME VILET ASAM MANIS + NASI | `exact` |
| 9 | IKAN QUE BAKAR / GR + NASI | IKAN QUE BAKAR / GR + NASI | `exact` |
| 10 | BARONANG BAKAR / GR + NASI | BARONANG BAKAR / GR + NASI | `exact` |
| 11 | IKAN BAWAL ASEM MANIS + NASI | IKAN BAWAL ASEM MANIS + NASI | `exact` |
| 12 | IKAN NILA GARANG ASEM + NASI | IKAN NILA GARANG ASEM + NASI | `exact` |
| 13 | AYAM GARANG ASEM + NASI | AYAM GARANG ASEM + NASI | `exact` |
| 14 | TONGKOL GARANG ASEM + NASI | TONGKOL GARANG ASEM + NASI | `exact` |
| 15 | GURAME GARANG ASEM + NASI | GURAME GARANG ASEM + NASI | `exact` |
| 16 | AYAM MERCON + NASI | AYAM MERCON + NASI | `exact` |
| 17 | TONGKOL SUIR PETE + NASI | TONGKOL SUIR PETE + NASI | `exact` |
| 18 | TONGKOL SUIR JENGKOL + NASI | TONGKOL SUIR JENGKOL + NASI | `exact` |
| 19 | AYAM BAKAR + NASI | AYAM BAKAR + NASI | `exact` |
| 20 | AYAM BAKAR SAMBEL LAMPUNG + NASI | AYAM BAKAR SAMBEL | `substring` |
| 21 | AYAM GORENG SAMBEL LAMPUNG + NASI | LAMPUNG + NASI | `substring` |
| 22 | AYAM ASAM MANIS + NASI | AYAM ASAM MANIS + NASI | `exact` |
| 23 | AYAM GORENG GEPREK TEPUNG + NASI | AYAM GORENG GEPREK | `substring` |
| 24 | AYAM BAKAR SAMBEL IJO + NASI | AYAM BAKAR SAMBEL IJO + NASI | `exact` |
| 25 | AYAM GORENG SAMBEL IJO + NASI | AYAM GORENG SAMBEL | `substring` |
| 26 | AYAM GORENG SAMBEL JUDES | AYAM GORENG SAMBEL IJO + NASI | `token_overlap_0.75` |
| 27 | NASI GORENG SEAFOOD | NASI GORENG SEAFOOD | `exact` |
| 28 | NASI GORENG SPESIAL | NASI GORENG SPESIAL | `exact` |
| 29 | NASI GORENG PETE | NASI GORENG PETE | `exact` |
| 30 | NASI GORENG JENGKOL | NASI GORENG JENGKOL | `exact` |
| 31 | NASI GORENG SOSIS | NASI GORENG SOSIS | `exact` |
| 32 | NASI GORENG BAKSO | NASI GORENG BAKSO | `exact` |
| 33 | NASI GORENG KORNET | NASI GORENG KORNET | `exact` |
| 34 | NASI GORENG TELOR DADAR | NASI GORENG TELOR DADAR | `exact` |
| 35 | NASI GORENG AYAM | AYAM GORENG SAMBEL JUDES | `token_overlap_0.67` |
| 36 | SEBLAK COBEK VIRAL | SEBLAK COBEK VIRAL | `exact` |
| 37 | SEBLAK SEAFOOD | SEBLAK SEAFOOD | `exact` |
| 38 | SEBLAK CEKER | SEBLAK CEKER | `exact` |
| 39 | CEKER MERCON | CEKER MERCON | `exact` |
| 40 | MIE TEK-TEK KUAH | MIE TEK - TEK KUAH | `exact` |
| 41 | MIE TEK-TEK SOSIS | MIE TEK - TEK SOSIS | `exact` |
| 42 | MIE TEK-TEK BAKSO | MIE TEK - TEK BAKSO | `exact` |
| 43 | MIE TEK-TEK KORNET | MIE TEK - TEK KORNET | `exact` |
| 44 | MIE TEK-TEK SEAFOOD | MIE TEK - TEK SEAFOOD | `exact` |
| 45 | KWETIAU GORENG BAKSO SOSIS | KWETIAU GORENG BAKSO SOSIS | `exact` |
| 46 | KWETIAU GORENG SEAFOOD | KWETIAU GORENG SEAFOOD | `exact` |
| 47 | KWETIAU KUAH SOSIS BAKSO | KWETIAU KUAH SOSIS BAKSO | `exact` |
| 48 | KWETIAU SPECIAL | KWETIAU SPECIAL | `exact` |
| 49 | KWETIAU AYAM | KWETIAU AYAM | `exact` |
| 50 | MIE TEK-TEK SPECIAL | MIE TEK - TEK SPECIAL | `exact` |
| 51 | MIE TEK-TEK AYAM | MIE TEK - TEK AYAM | `exact` |
| 52 | SEAFOOD TUMPAH | SEAFOOD TUMPAH | `exact` |
| 53 | CUMI GORENG TEPUNG + NASI | TEPUNG + NASI | `substring` |
| 54 | CUMI GORENG TEPUNG | CUMI GORENG TEPUNG + NASI | `substring` |
| 55 | CUMI SAOS ASAM MANIS | CUMI SAOS ASAM MANIS | `exact` |

