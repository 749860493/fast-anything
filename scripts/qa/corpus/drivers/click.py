import sys
sys.path.insert(0, "src")
import click

@click.command()
@click.option("--sort", type=click.Choice(["date", "name", "size"]))
@click.option("--limit", type=click.IntRange(1, 200))
@click.option("--tag", multiple=True)
@click.option("--quiet", is_flag=True)
@click.argument("paths", nargs=-1)
def listing(sort, limit, tag, quiet, paths):
    return limit + len(paths) + len(tag) + int(quiet) + len(sort)

checksum = 0
for i in range(1800):
    args = ["--sort", "date", "--limit", str(i % 200 + 1), "--quiet", "--tag", "docs", "--tag", "edited", "src", "tests"]
    checksum += listing.main(args, prog_name="list", standalone_mode=False)
print(checksum)
