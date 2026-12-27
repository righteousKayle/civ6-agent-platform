"""Synthetic-only channel. Never imported by production selectors."""

from .api import _select


def select(events, *, objective, model):
    return _select(events, objective, model, synthetic=True)


def examples(events, *, objective, model):
    return select(events, objective=objective, model=model)[0]
