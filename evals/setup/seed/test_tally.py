import unittest

from tally import count_words


class CountWordsTest(unittest.TestCase):
    def test_counts_each_word_ignoring_case(self):
        self.assertEqual(count_words("The cat saw the dog")["the"], 2)

    def test_keeps_an_apostrophe_inside_a_word(self):
        self.assertEqual(count_words("it's here")["it's"], 1)


if __name__ == "__main__":
    unittest.main()
