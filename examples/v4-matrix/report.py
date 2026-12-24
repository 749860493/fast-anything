import json

from scores import campaign_scores


if __name__ == "__main__":
    sizes = [1, 4, 8, 11, 64, 256, 512, 1024, 2048, 4096]
    print(json.dumps([campaign_scores(n, 42) for n in sizes]))
