"""Write the English for one spoken line."""


class English:
    """Hy-MT3, a small model made for translation."""

    def __init__(self, folder):
        from mlx_lm import load, stream_generate
        from mlx_lm.sample_utils import make_logits_processors

        self.model, self.tokenizer = load(str(folder))
        self.generate = stream_generate
        self.processors = make_logits_processors(repetition_penalty=1.05)

    @staticmethod
    def prompt(text, earlier=()):
        """The two forms the model was trained on: with and without background."""
        if not earlier:
            return ("Translate the following text into English. Note that you should only output the "
                    f"translated result without any additional explanation:\n\n{text}")
        background = "\n".join(f"{spoken} = {english}" for spoken, english in earlier)
        return (f"[Background Information]\nThe lines just before:\n{background}\n\n"
                "Please translate the following text into English, taking the provided background "
                f"information into consideration.\n\n[Source Text]\n{text}")

    def _write(self, prompt, limit):
        tokens = self.tokenizer.apply_chat_template([{"role": "user", "content": prompt}],
                                                    tokenize=True, add_generation_prompt=True)
        steps = self.generate(self.model, self.tokenizer, prompt=tokens, max_tokens=limit,
                              logits_processors=self.processors)
        return " ".join("".join(step.text for step in steps).split())

    def __call__(self, text, earlier=()):
        """Earlier lines, as (spoken, English), tell the model who and what this is about."""
        limit = min(200, 24 + 2 * len(text))
        english = self._write(self.prompt(text, earlier), limit)
        if any(english == before and text != spoken for spoken, before in earlier):
            # It repeated a line from the background instead of translating this one.
            english = self._write(self.prompt(text), limit)
        return english
