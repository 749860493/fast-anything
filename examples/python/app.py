from catalog import unique

def main():
    ids = [(n * 739) % 3100 for n in range(6000)]
    print(sum(sum(unique(ids)) for _ in range(8)))

if __name__ == "__main__":
    main()
