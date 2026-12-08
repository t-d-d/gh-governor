"""Count the words in a text file, and list the most common ones."""

import argparse
import re
from collections import Counter

WORD = re.compile(r"[a-z']+")


def count_words(text):
    """The number of times each word appears, ignoring case."""
    return Counter(WORD.findall(text.lower()))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path")
    parser.add_argument("--top", type=int, default=10)
    args = parser.parse_args(argv)
    with open(args.path, encoding="utf-8") as f:
        counts = count_words(f.read())
    for word, n in counts.most_common(args.top):
        print(f"{n:6} {word}")


if __name__ == "__main__":
    main()
