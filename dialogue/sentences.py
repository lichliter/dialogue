"""Turn the words of a phrase into subtitles that are whole sentences wherever possible."""
import re
from typing import NamedTuple


class Word(NamedTuple):
    text: str     # With the space before it, in languages that have spaces.
    start: float  # Seconds from the start of the phrase. Words kept from the phrase before are negative.
    end: float

    @property
    def middle(self):
        return (self.start + self.end) / 2


class Line(NamedTuple):
    text: str
    start: float
    end: float


TOUCHING = .15   # Seconds. A word this close to a cut may go on after it.
TOGETHER = 3.5   # Sentences that take no longer than this share a subtitle.


def ends(word):
    """Does a sentence end here? "Sr." and "3." are too likely to go on."""
    text = word.text.strip()
    return bool(re.search(r"[.!?…。！？؟;][\"'»”’)\]]*$", text)) and not (
        re.fullmatch(r"(\d{1,2}|\w{1,3})\.", text) and (text[0].isdigit() or text[0].isupper()))


def lines(words, length, *, cut=False, patience=3., apart=False):
    """The subtitles for a phrase, and how many seconds before its end the part begins that has to wait.

    At a cut the speaker goes on, so an unfinished sentence that is shorter than the patience waits for the
    rest of it. Otherwise only a word at the cut does. Sentences are put apart if there is time for that."""
    sentences, left = [], 0.
    for word in words:
        if not sentences or ends(sentences[-1][-1]):
            sentences.append([])
        sentences[-1].append(word)
    if cut and sentences:
        last, rest = sentences[-1], []
        if not ends(last[-1]) or last[-1].end > length - TOUCHING:
            if length - last[0].start <= patience:
                rest = sentences.pop()
            elif len(last) > 1 and last[-1].end > length - TOUCHING:
                rest = [last.pop()]
        if rest:
            # Halfway between the middles of two words, because the next reading can time them a little differently.
            left = length - ((sentences[-1][-1].middle + rest[0].middle) / 2 if sentences else rest[0].start - .1)
    shown = []
    for sentence in sentences:
        if shown and (not apart or sentence[-1].end - shown[-1][0].start <= TOGETHER):
            shown[-1] += sentence
        else:
            shown.append(sentence)
    return [Line("".join(word.text for word in s).strip(), s[0].start, s[-1].end) for s in shown], left
