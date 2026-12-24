import numpy as np
import pytest

from dialogue.segments import FRAME, RATE, Phrases


class Script:
    """Stands in for the voice detector: each frame's level says how likely it holds a voice."""
    def reset(self):
        pass

    def __call__(self, frame):
        return float(np.abs(frame).max())


def sound(*parts):
    return np.concatenate([np.full(round(seconds * RATE / FRAME) * FRAME, level, np.float32) for seconds, level in parts])


def cut(samples, step=1000):
    phrases = Phrases(Script())
    return [p for i in range(0, len(samples), step) for p in phrases.feed(samples[i:i + step])]


def test_a_pause_ends_a_phrase():
    first, second = cut(sound((1, 0), (2, .9), (1, 0), (1, .8), (1, 0)))
    assert first.start / RATE == pytest.approx(1 - .32, abs=.05)
    assert first.end / RATE == pytest.approx(3, abs=.05)
    assert second.start / RATE == pytest.approx(4 - .32, abs=.05)
    # The sound that led up to a phrase comes along.
    assert len(second.before) == second.start
    assert second.before[-1] == 0 and second.before[2 * RATE] == np.float32(.9)


def test_a_long_phrase_needs_less_of_what_came_before():
    first, second = cut(sound((3, .9), (1, 0), (5, .9), (1, 0)))
    assert len(first.audio) + len(first.before) <= 8 * RATE
    assert len(second.audio) + len(second.before) == pytest.approx(8 * RATE, abs=FRAME)


def test_the_size_of_the_packets_makes_no_difference():
    samples = sound((.5, 0), (1.2, .7), (.8, 0), (9, .9), (1, 0))
    for a, b in zip(cut(samples, 512), cut(samples, 4096), strict=True):
        assert (a.start, a.end) == (b.start, b.end)
        assert np.array_equal(a.audio, b.audio) and np.array_equal(a.before, b.before)


def test_a_long_speech_is_cut_where_it_is_calmest():
    calm = sound((5.2, .9), (.3, .6), (3, .9), (1, 0))
    first, second = cut(calm)
    assert 5.2 <= first.end / RATE <= 5.6
    assert second.start == first.start + len(first.audio)
    assert first.cut and not second.cut
    # Part of the first phrase may wait for the second, so its sound comes along.
    assert len(second.before) == second.start
    assert second.end / RATE == pytest.approx(8.5, abs=.1)


def test_a_click_is_not_speech():
    assert cut(sound((1, 0), (.064, .9), (1, 0))) == []


def test_a_jump_forgets_everything():
    phrases = Phrases(Script())
    list(phrases.feed(sound((1, .9))))
    phrases.reset()
    assert list(phrases.feed(sound((2, 0)))) == []
    (phrase,) = [p for p in phrases.feed(sound((1, .9), (1, 0)))]
    assert phrase.start / RATE == pytest.approx(2 - .32, abs=.05)
