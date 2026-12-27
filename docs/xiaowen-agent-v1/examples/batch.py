"""Synthetic shape fixture for A/B/C/D/I. Never use in production datasets."""
from __future__ import annotations

import json
import random
from pathlib import Path


def row() -> dict:
    return json.loads(Path(__file__).with_name('turn.json').read_text(encoding='utf-8'))


def encoded(n: int = 3, *, seed: int = 1) -> dict:
    """One unpadded Encoded record. The last action of large sets must remain reachable."""
    if n < 3:
        raise ValueError('this fixture expects at least 3 actions')
    rand = random.Random(seed)
    return {
        'obs_id': 'obs-40-4',
        'entity_ids': [None, 'city:7', 'player:1', None],
        'action_keys': [f'a{i + 1}' for i in range(n)],
        'states': [[rand.uniform(-1, 1) for _ in range(96)] for _ in range(4)],
        'actions': [[rand.uniform(-1, 1) for _ in range(64)] for _ in range(n)],
        'legal': [i != 2 for i in range(n)],
        'actor_index': [0 if i == 2 else 1 for i in range(n)],
        'verb_index': [2 if i == 2 else 1 for i in range(n)],
    }


def tiny_batch():
    """D can develop losses without importing a model or CUDA. Third item is invalid."""
    return {
        'logits': [[0.0, 0.0, 100.0], [1.0, 0.0, 20.0]],
        'legal': [[True, True, False], [True, True, False]],
        'chosen_index': [1, 0],
        'value_logits': [0.0, 0.0],
        'outcome': [1.0, 0.0],
    }
