from dialogue.english import English


def writer(*answers):
    english = English.__new__(English)
    english.asked = []

    def write(prompt, limit):
        english.asked.append(prompt)
        return answers[len(english.asked) - 1]
    english._write = write
    return english


def test_earlier_lines_come_as_background():
    english = writer("He is late.")
    assert english("Il est en retard.", [("Où est Paul ?", "Where is Paul?")]) == "He is late."
    (prompt,) = english.asked
    assert "Où est Paul ? = Where is Paul?" in prompt and prompt.endswith("[Source Text]\nIl est en retard.")


def test_a_repeated_background_line_is_written_again():
    english = writer("Where is Paul?", "He is late.")
    assert english("Il est en retard.", [("Où est Paul ?", "Where is Paul?")]) == "He is late."
    assert "Background" not in english.asked[1]


def test_a_real_repetition_stays():
    english = writer("Yes.")
    assert english("Oui.", [("Oui.", "Yes.")]) == "Yes."
    assert len(english.asked) == 1
