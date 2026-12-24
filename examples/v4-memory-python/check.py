from irrigation import water_ml

assert water_ml(0, 0) == 0
assert water_ml(5, 0) == 5 * 35
assert water_ml(30, 30) == 30 * 35
assert water_ml(35, 30) == 30 * 35 + 5 * 12
assert water_ml(10_800, 30) == 30 * 35 + 30 * 12
assert water_ml(10_801, 30) == 31 * 35 + 30 * 12
for invalid in [(-1, 0), (604_801, 0), (1, -1), (1, 10_771), (1.5, 90)]:
    try:
        water_ml(*invalid)
    except ValueError:
        continue
    raise AssertionError(invalid)
