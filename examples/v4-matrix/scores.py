"""Batch scoring of four campaigns from two compact integer factor tables."""

import hashlib

import numpy as np


def campaign_scores(size, seed):
    if type(size) is not int or not 1 <= size <= 4096:
        raise ValueError("use a batch of 1 to 4096 customers")
    if type(seed) is not int or not 0 <= seed < 1000:
        raise ValueError("invalid batch")
    generator = np.random.default_rng(seed)
    customers = generator.integers(-20, 21, size=(size, 8), dtype=np.int32)
    products = generator.integers(-20, 21, size=(8, size), dtype=np.int32)
    weights = generator.integers(-20, 21, size=(size, 4), dtype=np.int32)
    scores = customers @ products @ weights
    return hashlib.sha256(scores.tobytes()).hexdigest()
