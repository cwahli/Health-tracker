import { Type } from '@google/genai';

/**
 * Contract #934 / M0a #935 — capped item-level schema for `food_compare_live`.
 *
 * Deliberately lean: every visible item keeps `id + label + box_2d`, while the
 * expensive clinical detail (rank / level / 10-nutrient vector / reason) is
 * capped to the top-N plus worst callouts so a live phone session stays fast.
 */
export const foodCompareLiveResponseSchema = {
  type: Type.OBJECT,
  properties: {
    summary: {
      type: Type.STRING,
      description: 'One or two sentences on the visible choice landscape versus the patient targets.',
    },
    recommendedId: {
      type: Type.STRING,
      description: 'id of the single best candidate in items[] (must reference an emitted item).',
    },
    items: {
      type: Type.ARRAY,
      description:
        'EVERY visible dish/product, one entry per distinct physical item across all images. Capped fields only: id + label + box_2d + sourceImageIndex.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: {
            type: Type.STRING,
            description: 'Stable short id: i1, i2, i3 … Referenced by ranked[].id and recommendedId.',
          },
          label: {
            type: Type.STRING,
            description: "Item name as 'Local Name / English Translation' (identity stays as seen on the label/menu).",
          },
          box_2d: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
            description:
              'Tight box around this item as [ymin, xmin, ymax, xmax], normalized 0-1000 (y vertical, x horizontal). Hug the item, not the shelf or the whole photo.',
          },
          sourceImageIndex: {
            type: Type.INTEGER,
            description: '0-based index of the photo containing this item (default 0).',
          },
        },
        required: ['id', 'label', 'box_2d', 'sourceImageIndex'],
      },
    },
    ranked: {
      type: Type.ARRAY,
      description:
        'FULL detail ONLY for the top-N candidates plus the worst/avoid callouts (as instructed in the prompt). Never repeat detail for uncapped items.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: {
            type: Type.STRING,
            description: 'Must match an id emitted in items[].',
          },
          rank: {
            type: Type.INTEGER,
            description: '1 = most suitable for this patient, ascending to least suitable.',
          },
          level: {
            type: Type.STRING,
            enum: ['good', 'neutral', 'warning', 'alert'],
            description: "Traffic-light level: 'good' (best), 'neutral', 'warning', 'alert' (avoid).",
          },
          approxNutrients: {
            type: Type.OBJECT,
            description:
              'Approximate per-serving nutrients from clinical/agent memory. Track strictly the 10 patient allowance keys. Do NOT emit meal-logging trace minerals (no selenium, iodine, phosphorus, zinc, vitamin B12).',
            properties: {
              calories: { type: Type.NUMBER },
              saturatedFat: { type: Type.NUMBER },
              sodium: { type: Type.NUMBER },
              protein: { type: Type.NUMBER },
              carbohydrates: { type: Type.NUMBER },
              totalFibre: { type: Type.NUMBER },
              potassium: { type: Type.NUMBER },
              solubleFibre: { type: Type.NUMBER },
              addedSugar: { type: Type.NUMBER },
              transFat: { type: Type.NUMBER },
            },
            required: [
              'calories', 'saturatedFat', 'sodium', 'protein', 'carbohydrates',
              'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat',
            ],
          },
          short_reason: {
            type: Type.STRING,
            description: 'Why this rank/level for THIS patient, <= 18 words (surplus or deficit it moves).',
          },
        },
        required: ['id', 'rank', 'level', 'approxNutrients', 'short_reason'],
      },
    },
  },
  required: ['summary', 'recommendedId', 'items', 'ranked'],
};

/**
 * Contract #934 follow-up — two-pass progressive streaming schemas.
 *
 * Pass 1 is deliberately tiny: only item identity + box + coarse rank/level
 * (no summary, no short_reason, no approxNutrients) so each item object closes
 * and streams to the canvas as early as possible.
 */
export const foodCompareLivePass1ResponseSchema = {
  type: Type.OBJECT,
  properties: {
    items: {
      type: Type.ARRAY,
      description:
        'EVERY visible edible item, one entry per distinct physical item. Coarse pass: id + label + box_2d + rank + level only.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: {
            type: Type.STRING,
            description: 'Stable short id: i1, i2, i3 …',
          },
          label: {
            type: Type.STRING,
            description: "Item name as 'Local Name / English Translation'.",
          },
          box_2d: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
            description:
              'Tight box around this item as [ymin, xmin, ymax, xmax], normalized 0-1000 (y vertical, x horizontal).',
          },
          rank: {
            type: Type.INTEGER,
            description: '1 = most suitable for this patient, ascending to least suitable.',
          },
          level: {
            type: Type.STRING,
            enum: ['good', 'neutral', 'warning', 'alert'],
            description: "Traffic-light level: 'good' (best), 'neutral', 'warning', 'alert' (avoid).",
          },
        },
        required: ['id', 'label', 'box_2d', 'rank', 'level'],
      },
    },
  },
  required: ['items'],
};

/**
 * Pass 2 enriches the Pass 1 items in the background: full 10-key allowance
 * vectors + short_reason + target-driven re-ranking. No boxes (never moves
 * an already-rendered box) and no tools / catalog path.
 */
export const foodCompareLivePass2ResponseSchema = {
  type: Type.OBJECT,
  properties: {
    summary: {
      type: Type.STRING,
      description: 'One or two sentences on the visible choice landscape versus the patient targets.',
    },
    recommendedId: {
      type: Type.STRING,
      description: 'id of the single best candidate in ranked[] (must reference an input item id).',
    },
    ranked: {
      type: Type.ARRAY,
      description: 'Full clinical detail for EVERY Pass 1 item id, in ascending rank order.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: {
            type: Type.STRING,
            description: 'Must match an id from the Pass 1 item list.',
          },
          rank: {
            type: Type.INTEGER,
            description: '1 = most suitable for this patient, ascending to least suitable.',
          },
          level: {
            type: Type.STRING,
            enum: ['good', 'neutral', 'warning', 'alert'],
            description: "Traffic-light level: 'good' (best), 'neutral', 'warning', 'alert' (avoid).",
          },
          approxNutrients: {
            type: Type.OBJECT,
            description:
              'Approximate per-serving nutrients from clinical/agent memory. Strictly the 10 patient allowance keys.',
            properties: {
              calories: { type: Type.NUMBER },
              saturatedFat: { type: Type.NUMBER },
              sodium: { type: Type.NUMBER },
              protein: { type: Type.NUMBER },
              carbohydrates: { type: Type.NUMBER },
              totalFibre: { type: Type.NUMBER },
              potassium: { type: Type.NUMBER },
              solubleFibre: { type: Type.NUMBER },
              addedSugar: { type: Type.NUMBER },
              transFat: { type: Type.NUMBER },
            },
            required: [
              'calories', 'saturatedFat', 'sodium', 'protein', 'carbohydrates',
              'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat',
            ],
          },
          short_reason: {
            type: Type.STRING,
            description: 'Why this rank/level for THIS patient, <= 18 words (surplus or deficit it moves).',
          },
        },
        required: ['id', 'rank', 'level', 'approxNutrients', 'short_reason'],
      },
    },
  },
  required: ['summary', 'recommendedId', 'ranked'],
};

/**
 * One-call progressive single-pass schema (Contract #934 speed addendum):
 * preserve the daily RPD cap by spending ONE streamed request per section.
 * Property order is deliberate: `items[]` (lean box + coarse rank/level)
 * closes and streams FIRST; `ranked[]` (approxNutrients + short_reason +
 * refined rank/level), `summary` and `recommendedId` follow in the same
 * response and patch the already-rendered boxes when the stream completes.
 */
export const foodCompareLiveSinglePassResponseSchema = {
  type: Type.OBJECT,
  properties: {
    items: {
      type: Type.ARRAY,
      description:
        'FIRST: EVERY visible edible item, one entry per distinct physical item. Lean identity: id + label + box_2d + rank + level only.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Stable short id: i1, i2, i3 …' },
          label: { type: Type.STRING, description: "Item name as 'Local Name / English Translation'." },
          box_2d: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
            description:
              'Tight box around this item as [ymin, xmin, ymax, xmax], normalized 0-1000 (y vertical, x horizontal).',
          },
          rank: { type: Type.INTEGER, description: '1 = most suitable for this patient, ascending.' },
          level: {
            type: Type.STRING,
            enum: ['good', 'neutral', 'warning', 'alert'],
            description: "Traffic-light level: 'good' (best), 'neutral', 'warning', 'alert' (avoid).",
          },
        },
        required: ['id', 'label', 'box_2d', 'rank', 'level'],
      },
    },
    ranked: {
      type: Type.ARRAY,
      description:
        'SECOND: full clinical detail for every emitted item id (compact numeric approxNutrients). Must follow items[].',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Must match an id emitted in items[].' },
          rank: { type: Type.INTEGER, description: '1 = most suitable, ascending to least suitable.' },
          level: {
            type: Type.STRING,
            enum: ['good', 'neutral', 'warning', 'alert'],
            description: "Traffic-light level: 'good' (best), 'neutral', 'warning', 'alert' (avoid).",
          },
          approxNutrients: {
            type: Type.OBJECT,
            description:
              'Approximate per-serving nutrients from clinical/agent memory. Strictly the 10 patient allowance keys; never emit trace minerals.',
            properties: {
              calories: { type: Type.NUMBER },
              saturatedFat: { type: Type.NUMBER },
              sodium: { type: Type.NUMBER },
              protein: { type: Type.NUMBER },
              carbohydrates: { type: Type.NUMBER },
              totalFibre: { type: Type.NUMBER },
              potassium: { type: Type.NUMBER },
              solubleFibre: { type: Type.NUMBER },
              addedSugar: { type: Type.NUMBER },
              transFat: { type: Type.NUMBER },
            },
            required: [
              'calories', 'saturatedFat', 'sodium', 'protein', 'carbohydrates',
              'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat',
            ],
          },
          short_reason: {
            type: Type.STRING,
            description: 'Why this rank/level for THIS patient, <= 18 words.',
          },
        },
        required: ['id', 'rank', 'level', 'approxNutrients', 'short_reason'],
      },
    },
    summary: {
      type: Type.STRING,
      description: 'LAST: one or two sentences on the visible choice landscape versus the patient targets.',
    },
    recommendedId: {
      type: Type.STRING,
      description: 'id of the single best candidate in items[] (must reference an emitted item).',
    },
  },
  required: ['items', 'ranked', 'summary', 'recommendedId'],
};

/**
 * Contract #934 90% recall — background second-look refinement schema.
 * Returns ONLY missed items, label upgrades for existing coarse ids and the
 * remaining unresolved coarse ids (so a shelf can be marked complete).
 */
export const foodCompareLiveRefineResponseSchema = {
  type: Type.OBJECT,
  properties: {
    newItems: {
      type: Type.ARRAY,
      description:
        'Missed clearly visible edible food/beverage products not present in alreadyFoundOnShelf. Empty when nothing was missed.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'New id: n1, n2 …' },
          label: { type: Type.STRING, description: "Item name as 'Local Name / English Translation'." },
          box_2d: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
            description: 'Tight box [ymin, xmin, ymax, xmax] normalized 0-1000.',
          },
          rank: { type: Type.INTEGER, description: '1 = most suitable for this patient.' },
          level: { type: Type.STRING, enum: ['good', 'neutral', 'warning', 'alert'] },
          calories: { type: Type.NUMBER, description: 'Approximate kcal per serving.' },
          short_reason: { type: Type.STRING, description: '<= 18 words.' },
        },
        required: ['id', 'label', 'box_2d', 'rank', 'level', 'calories', 'short_reason'],
      },
    },
    upgrades: {
      type: Type.ARRAY,
      description: 'Existing alreadyFoundOnShelf ids whose label is more specific at 1280px.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Exact existing id from alreadyFoundOnShelf.' },
          label: { type: Type.STRING, description: "Upgraded specific label 'Local Name / English Translation'." },
        },
        required: ['id', 'label'],
      },
    },
    unresolvedIds: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Existing coarse ids that remain unreadable/generic even at 1280px. Empty when all are resolved.',
    },
    summary: { type: Type.STRING, description: 'Short summary of what refinement found.' },
  },
  required: ['newItems', 'upgrades', 'unresolvedIds', 'summary'],
};
