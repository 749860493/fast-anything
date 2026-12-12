def unique(values):
    seen = []
    for value in values:
        if value not in seen:
            seen.append(value)
    return seen
