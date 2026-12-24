import json

from irrigation import water_ml


def main():
    # Twelve greenhouse zones need different drip times after priming.
    week = 7 * 24 * 60 * 60
    volumes = [water_ml(week, 90 + 15 * zone) for zone in range(12)]
    print(json.dumps({"weekly_ml_by_zone": volumes}))


if __name__ == "__main__":
    main()
