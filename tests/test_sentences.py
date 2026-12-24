import pytest

from dialogue.sentences import Word, ends, lines


def spoken(text, start=0., step=.5):
    """Words of .4 seconds, one every half second."""
    return [Word((" " if i else "") + word, start + i * step, start + i * step + .4) for i, word in enumerate(text.split())]


@pytest.mark.parametrize("text,end", [
    ("comida.", True), (" ¿verdad?", True), ("です。", True), ("καλά;", True), ("\"Sí!\"", True), ("نعم؟", True), ("đi.", True),
    ("1990.", True), ("comida", False), ("comida,", False), ("Sr.", False), ("3.", False)])
def test_where_a_sentence_ends(text, end):
    assert ends(Word(text, 0, 1)) == end


def test_a_phrase_is_one_subtitle_when_it_is_already_late():
    shown, left = lines(spoken("Hola. Esta es la comida que tenemos aquí."), 5)
    assert [line.text for line in shown] == ["Hola. Esta es la comida que tenemos aquí."] and left == 0
    assert (shown[0].start, shown[0].end) == (0, 3.9)


def test_sentences_are_put_apart_unless_they_are_short():
    shown, _ = lines(spoken("Hola. Muy bien. Esta es la comida que tenemos aquí en casa."), 6, apart=True)
    assert [(line.text, line.start) for line in shown] == [
        ("Hola. Muy bien.", 0), ("Esta es la comida que tenemos aquí en casa.", 1.5)]


def test_the_start_of_a_sentence_waits_for_the_rest():
    words = spoken("Necesita mucha agua caliente ahora. Entonces este pollo")
    shown, left = lines(words, 3.9, cut=True)
    assert [line.text for line in shown] == ["Necesita mucha agua caliente ahora."]
    # Between the last word that is shown and the first one that waits.
    assert 2.2 < 3.9 - left < 2.7
    # The rest arrives with the next phrase, whose times start at the cut.
    shown, left = lines(spoken("Entonces este pollo necesita agua.", 2.5 - 3.9), 2)
    assert [line.text for line in shown] == ["Entonces este pollo necesita agua."] and shown[0].start == pytest.approx(-1.4)


def test_a_long_sentence_only_waits_when_there_is_time():
    words = spoken("y se nos dice en cada bolsa cuánta agua se")
    shown, left = lines(words, 4.9, cut=True)
    # The last word touches the cut, so it may not be complete.
    assert shown[0].text == "y se nos dice en cada bolsa cuánta agua" and 4.2 < 4.9 - left < 4.7
    shown, left = lines(words, 4.9, cut=True, patience=6.5)
    assert shown == [] and left == pytest.approx(5)
    # But not twice.
    again = spoken("y se nos dice en cada bolsa cuánta agua se necesita para preparar la", -4.9)
    assert len(lines(again, 2.6, cut=True, patience=6.5)[0]) == 1


def test_a_sentence_that_ends_before_the_cut_is_complete():
    words = spoken("Esta es la comida.")
    assert lines(words, 2.5, cut=True) == lines(words, 2.5)
    assert lines(words, 2, cut=True)[0] == []


def test_a_phrase_can_be_empty():
    assert lines([], 3, cut=True) == ([], 0)
