# Task 4 — 10-Crop A/B: Single Isolated Native Crop (No Badge) vs 3×3 Grid

- Model: `deepseek-v4.1-flash-1214` (OpenKodo), `reasoning_effort:none`, `response_format:json_object`, `max_tokens:1024`, **10 calls**.
- Single crop changed the label vs grid r1 in **10/10** cases; single-crop exact-GT hits fixing a grid miss: **3/10**.

| Frame # | GT name | Px | Grid r1 | Single-crop output | Exact GT match? | Bucket |
|---|---|---|---|---|---|---|
| FRZ_04\|1 | McCain Noisette | 156x108 | Röstete Kartoffelchips (potato chips) | Roisette chocolate candy | no | `grid_bleed_or_badge_occluded` |
| FRZ_04\|4 | Findus Gratin Dauphinois | 127x150 | Kartoffelchips (potato chips) | Chocolate chip cookies | no | `grid_bleed_or_badge_occluded` |
| FRZ_01\|12 | L'Angelys Chocolat | 178x81 | Magnum ice cream bars | Magnum ice cream bar | no | `gt_wrong_or_unidentifiable` |
| FRZ_01\|15 | Auchan Crème Brûlée | 173x121 | Extrême Vanilla Praliné ice cream cones | Extrême Vanilla Pearls ice cream cones | no | `gt_wrong_or_unidentifiable` |
| FRZ_01\|16 | Extrême Café | 130x127 | Extrême ice cream cones | packaged food product (unidentified) | no | `alias_hit_in_run1_broad_alias (crop blurry GT mismatch)` |
| FRZ_01\|18 | Magnum Mini x10 | 216x125 | Mint chocolate ice cream bars | Milk chocolate bar | no | `grid_bleed_or_badge_occluded` |
| FRG_07\|2 | Delhaize Poivrons en lanières | 497x1075 | frozen cauliflower in bag | Frozen mixed bell pepper strips (red, yellow, green) | YES | `grid_bleed_or_badge_occluded` |
| FRG_04\|2 | Oasis Tropical | 149x605 | Red Bull Energy Drink can | Monster Energy drink can | no | `model_genuinely_wrong` |
| FRZ_01\|14 | Ferrero Collection | 173x140 | Mövenpick Collection ice cream | Ferrero Collection chocolates | YES | `model_genuinely_wrong` |
| FRG_03\|2 | SUNQUEEN salad / produce bag | 518x989 | Savoieenne green snack bag | SunQueen dried fruit and nut snack pouch | YES | `model_genuinely_wrong` |

## Verdict — did removing grid bleed/badge fix misses?

- **Fixed by single crop (grid bleed/confusion confirmed):** `FRG_07#2` Delhaize Poivrons (grid: frozen cauliflower → single: Frozen mixed bell pepper strips, exact), `FRZ_01#14` Ferrero Collection (grid: Mövenpick ice cream → single: Ferrero Collection chocolates, exact), `FRG_03#2` SUNQUEEN salad bag (grid: Savoieenne green snack bag → single: SunQueen snack pouch, exact).
- **FRZ_04 #1/#4:** single crop removed the repeated `Kartoffelchips` label (grid collapse), but returned other wrong products (`Roisette chocolate candy`, `Chocolate chip cookies`) — small blurry/upside-down crops remain unreadable; grid bleed was a real factor but not the only blocker.
- **FRZ_01 #12/#15/#16 (owner-named bleed cases):** single crops still yield Magnum / Extrême Vanilla Pearls / unidentified packaged food — crop content itself is the neighbouring/overlapping product (GT box/label mismatch), not model grid bleed.
- **FRZ_01 #18 Magnum Mini x10:** single crop still wrong (`Milk chocolate bar`) — upside-down small text unreadable even without grid.
- **Readable genuinely-wrong Oasis Tropical:** single crop still gives `Monster Energy drink can` (not exact) — genuine model misread, unaffected by grid packing.
- **Overall:** single-crop A/B fixed 3/10 (all grid-bleed/confusion cases), changed 10/10; grid packing removal helps but is NOT the main remaining blocker compared with photo capture/readability and Stage-1 localization.
