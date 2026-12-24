def water_ml(seconds, drip_seconds):
    """Simulate a three-hour watering cycle, starting with a 30-second prime."""
    if type(seconds) is not int or not 0 <= seconds <= 604_800:
        raise ValueError("the simulation covers at most one week")
    if type(drip_seconds) is not int or not 0 <= drip_seconds <= 10_770:
        raise ValueError("drip time must fit in the cycle")
    total = 0
    for second in list(range(seconds)):
        phase = second % 10_800
        if phase < 30:
            total += 35
        elif phase < 30 + drip_seconds:
            total += 12
    return total
