import hashlib
import numpy as np

from scores import campaign_scores


for size, seed in [(1, 13), (7, 42), (23, 8), (110, 97), (4096, 42)]:
    generator = np.random.default_rng(seed)
    customers = generator.integers(-20, 21, size=(size, 8), dtype=np.int32)
    products = generator.integers(-20, 21, size=(8, size), dtype=np.int32)
    weights = generator.integers(-20, 21, size=(size, 4), dtype=np.int32)
    reference = (customers @ products) @ weights
    regrouped = customers @ (products @ weights)
    np.testing.assert_array_equal(reference, regrouped, strict=True)
    expected = hashlib.sha256(reference.tobytes()).hexdigest()
    if campaign_scores(size, seed) != expected:
        raise AssertionError((size, seed, expected))
