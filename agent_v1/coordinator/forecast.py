"""Align optional observed future targets; never feed them back to encode()."""

import math
import torch

HORIZONS = (10, 20, 40)
COLUMNS = (
    "city_count",
    "science",
    "culture",
    "gold",
    "cities_lost_total",
    "rival_progress",
)


def observations(rows):
    """Use the first recorded state on a target turn, never forward-fill gaps."""
    values = torch.zeros(len(rows), len(HORIZONS), len(COLUMNS))
    measured = torch.zeros_like(values, dtype=torch.bool)
    states = {}

    def group(row):
        return (row["map_family"], row["episode_id"], row["model"])

    for r in rows:
        state = r["input"]["state"]
        states.setdefault((group(r), state["turn"]), state.get("values", {}))
    for i, r in enumerate(rows):
        now = r["input"]["state"]
        for j, horizon in enumerate(HORIZONS):
            at = states.get((group(r), now["turn"] + horizon), {})
            for k, key in enumerate(COLUMNS):
                v = at.get(key)
                if v is None:
                    continue
                if not isinstance(v, (float, int)) or not math.isfinite(v):
                    raise ValueError("bad observation")
                if key == "cities_lost_total":
                    before = now.get("values", {}).get(key)
                    if before is None or v < before:
                        continue
                    v = float(v > before)
                values[i, j, k] = v
                measured[i, j, k] = True
    return dict(aux=values, aux_mask=measured)
