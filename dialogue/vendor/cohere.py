"""Cohere Transcribe 2 in MLX: greedy reading in 14 languages, with a time for every word.

Adapted from mlx-audio 0.6.10 (MIT) and its port of the Transformers model (Apache-2.0), see
LICENSE.cohere. Reduced to one quantized checkpoint and one short recording at a time. Times come
from the CTC head, which is precise to 80 ms. The language is the model's own guess for the
language slot of its prompt."""
import json
from pathlib import Path
import re
from types import SimpleNamespace
import unicodedata

import mlx.core as mx
import mlx.nn as nn
import numpy as np

from ..sentences import Word

RATE = 16000
PROMPT = "<|startofcontext|><|startoftranscript|><|pnc|><|verbatim|>"
STEP = .08  # Seconds per frame of the timing head.


def filterbank(bands=128, size=512):
    """Triangles on Slaney's mel scale, which is linear up to 1 kHz and logarithmic above."""
    top = 15 + 27 * np.log(RATE / 2000) / np.log(6.4)
    mel = np.linspace(0, top, bands + 2)
    edges = np.where(mel < 15, mel * 200 / 3, 1000 * 6.4 ** ((mel - 15) / 27))
    low, middle, high = edges[:-2, None], edges[1:-1, None], edges[2:, None]
    bins = np.linspace(0, RATE / 2, size // 2 + 1)
    slopes = np.minimum((bins - low) / (middle - low), (high - bins) / (high - middle))
    return (np.maximum(0, slopes) * 2 / (high - low)).astype(np.float32)


def log_mel(samples, filters):
    """NeMo's frontend: pre-emphasis, 25 ms Hann frames every 10 ms, each band normalized."""
    x = samples.astype(np.float32)
    x[1:] -= .97 * samples[:-1]
    frames = np.lib.stride_tricks.sliding_window_view(np.pad(x, 256), 512)[::160][:-1]
    window = np.pad(np.hanning(400).astype(np.float32), 56)
    mel = np.log((np.abs(np.fft.rfft(frames * window)) ** 2).astype(np.float32) @ filters.T + 2 ** -24)
    return (mel - mel.mean(axis=0)) / (mel.std(axis=0, ddof=1) + 1e-5)


class FeedForward(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.gate_proj = nn.Linear(c.hidden_size, c.intermediate_size, bias=c.mlp_bias)
        self.up_proj = nn.Linear(c.hidden_size, c.intermediate_size, bias=c.mlp_bias)
        self.down_proj = nn.Linear(c.intermediate_size, c.hidden_size, bias=c.mlp_bias)

    def __call__(self, x):
        return self.down_proj(nn.silu(self.gate_proj(x)) * self.up_proj(x))


class Attention(nn.Module):
    def __init__(self, c, *, encoder=False, cross=False):
        super().__init__()
        self.heads, self.cross = c.num_attention_heads, cross
        self.head_dim = getattr(c, "head_dim", c.hidden_size // self.heads)
        self.kv_heads = self.heads if encoder or cross else c.num_key_value_heads
        width = self.heads * self.head_dim
        self.q_proj = nn.Linear(c.hidden_size, width, bias=c.attention_bias)
        self.k_proj = nn.Linear(c.hidden_size, self.kv_heads * self.head_dim, bias=c.attention_bias)
        self.v_proj = nn.Linear(c.hidden_size, self.kv_heads * self.head_dim, bias=c.attention_bias)
        self.o_proj = nn.Linear(width, c.hidden_size, bias=encoder or c.attention_bias)
        self.q_norm = nn.RMSNorm(self.head_dim, eps=c.rms_norm_eps)
        self.k_norm = nn.RMSNorm(self.head_dim, eps=c.rms_norm_eps)
        if not cross:
            self.rope = nn.RoPE(self.head_dim, traditional=False, base=c.rope_parameters["rope_theta"])

    def _heads(self, x, count):
        return x.reshape(1, -1, count, self.head_dim)

    def __call__(self, x, mask=None, cache=None, memory=None):
        q = self.q_norm(self._heads(self.q_proj(x), self.heads)).transpose(0, 2, 1, 3)
        if self.cross and "cross" in cache:
            k, v = cache["cross"]
        else:
            source = memory if self.cross else x
            k = self.k_norm(self._heads(self.k_proj(source), self.kv_heads)).transpose(0, 2, 1, 3)
            v = self._heads(self.v_proj(source), self.kv_heads).transpose(0, 2, 1, 3)
            if self.cross:
                cache["cross"] = k, v
        if not self.cross:
            offset = 0 if cache is None or "self" not in cache else cache["self"][0].shape[2]
            q, k = self.rope(q, offset=offset), self.rope(k, offset=offset)
            if cache is not None:
                if offset:
                    k = mx.concatenate((cache["self"][0], k), axis=2)
                    v = mx.concatenate((cache["self"][1], v), axis=2)
                cache["self"] = k, v
        y = mx.fast.scaled_dot_product_attention(q, k, v, scale=self.head_dim ** -.5, mask=mask)
        return self.o_proj(y.transpose(0, 2, 1, 3).reshape(1, x.shape[1], -1))


class Convolution(nn.Module):
    def __init__(self, c):
        super().__init__()
        d, k = c.hidden_size, c.conv_kernel_size
        self.pointwise_conv1 = nn.Conv1d(d, 2 * d, 1, bias=c.convolution_bias)
        self.depthwise_conv = nn.Conv1d(d, d, k, padding=k // 2, groups=d, bias=c.convolution_bias)
        self.norm = nn.BatchNorm(d, eps=1e-5)
        self.pointwise_conv2 = nn.Conv1d(d, d, 1, bias=c.convolution_bias)

    def __call__(self, x):
        a, b = mx.split(self.pointwise_conv1(x), 2, axis=-1)
        return self.pointwise_conv2(nn.silu(self.norm(self.depthwise_conv(a * mx.sigmoid(b)))))


class Subsampler(nn.Module):
    def __init__(self, c):
        super().__init__()
        k, s, d = c.subsampling_conv_kernel_size, c.subsampling_conv_stride, c.subsampling_conv_channels
        self.layers = [nn.Conv2d(1, d, k, stride=s, padding=k // 2), nn.SiLU()]
        count = c.subsampling_factor.bit_length() - 1
        for _ in range(count - 1):
            self.layers += [nn.Conv2d(d, d, k, stride=s, padding=k // 2, groups=d), nn.Conv2d(d, d, 1), nn.SiLU()]
        self.linear = nn.Linear(d * (c.num_mel_bins // s ** count), c.hidden_size)

    def __call__(self, x):
        x = x[:, :, :, None]
        for layer in self.layers:
            x = layer(x)
        # Channels come before mel bins within each time step.
        return self.linear(x.transpose(0, 1, 3, 2).reshape(1, x.shape[1], -1))


class EncoderLayer(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.feed_forward1, self.feed_forward2 = FeedForward(c), FeedForward(c)
        self.self_attn, self.conv = Attention(c, encoder=True), Convolution(c)
        for name in ("norm_feed_forward1", "norm_feed_forward2", "norm_self_att", "norm_conv"):
            setattr(self, name, nn.RMSNorm(c.hidden_size, eps=c.rms_norm_eps))

    def __call__(self, x):
        x = x + .5 * self.feed_forward1(self.norm_feed_forward1(x))
        x = x + self.self_attn(self.norm_self_att(x))
        x = x + self.conv(self.norm_conv(x))
        return x + .5 * self.feed_forward2(self.norm_feed_forward2(x))


class Encoder(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.subsampler = Subsampler(c)
        self.layers = [EncoderLayer(c) for _ in range(c.num_hidden_layers)]
        self.out_norm = nn.RMSNorm(c.hidden_size, eps=c.rms_norm_eps)

    def __call__(self, features, timed):
        x = self.subsampler(features)
        for i, layer in enumerate(self.layers):
            x = layer(x)
            if i == timed:
                state = x
        return self.out_norm(x), state


class DecoderLayer(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.self_attn, self.encoder_attn, self.mlp = Attention(c), Attention(c, cross=True), FeedForward(c)
        for name in ("input_layernorm", "post_attention_layernorm", "final_layernorm"):
            setattr(self, name, nn.RMSNorm(c.hidden_size, eps=c.rms_norm_eps))

    def __call__(self, x, memory, cache):
        x = x + self.self_attn(self.input_layernorm(x), "causal" if x.shape[1] > 1 else None, cache)
        x = x + self.encoder_attn(self.post_attention_layernorm(x), None, cache, memory)
        return x + self.mlp(self.final_layernorm(x))


class Decoder(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.embed_tokens = nn.Embedding(c.vocab_size, c.hidden_size)
        self.layers = [DecoderLayer(c) for _ in range(c.num_hidden_layers)]
        self.norm = nn.RMSNorm(c.hidden_size, eps=c.rms_norm_eps)
        self.proj = nn.Linear(c.encoder_hidden_size, c.hidden_size, bias=False)

    def __call__(self, ids, memory, cache):
        x = self.embed_tokens(ids)
        for layer, state in zip(self.layers, cache):
            x = layer(x, memory, state)
        return self.embed_tokens.as_linear(self.norm(x[:, -1:]))


class Model(nn.Module):
    def __init__(self, config):
        super().__init__()
        heads = config["alignment_head_config"]
        self.timed = heads["word_timestamp_layer"]
        self.model = {"encoder": Encoder(SimpleNamespace(**config["encoder_config"])),
                      "decoder": Decoder(SimpleNamespace(**config["decoder_config"]))}
        self.word_timestamp_head = [None] * self.timed + [
            nn.Conv1d(config["encoder_config"]["hidden_size"], heads["vocab_size"], 1)]


def plain(text):
    """The CTC head knows no capitals or spaces, and of all the punctuation only the decimal point."""
    return "".join("." if c in ".\u066b" else c.casefold() for c in unicodedata.normalize("NFKC", text)
                   if c in ".\u066b" or unicodedata.category(c)[0] not in "CPSZ")


def ctc_spans(logits, labels, blank):
    """Viterbi alignment. One range of frames per label, or None if they don't fit."""
    targets = np.full(2 * len(labels) + 1, blank)
    targets[1::2] = labels
    previous = np.full(len(targets), -np.inf)
    previous[:2] = logits[0, targets[:2]]
    back = np.zeros((len(logits), len(targets)), np.int8)
    skip = np.zeros(len(targets), bool)
    skip[2:] = (targets[2:] != blank) & (targets[2:] != targets[:-2])
    for frame in range(1, len(logits)):
        one = np.concatenate(([-np.inf], previous[:-1]))
        two = np.where(skip, np.concatenate(([-np.inf] * 2, previous[:-2])), -np.inf)
        options = np.stack((previous, one, two))
        back[frame] = options.argmax(axis=0)
        previous = options.max(axis=0) + logits[frame, targets]
    state = len(targets) - 1 - int(previous[-1] < previous[-2])
    if not np.isfinite(previous[state]):
        return None
    path = np.empty(len(logits), int)
    for frame in range(len(logits) - 1, -1, -1):
        path[frame] = state
        state -= int(back[frame, state])
    return [np.flatnonzero(path == 2 * i + 1)[[0, -1]] + (0, 1) for i in range(len(labels))]


class Cohere:
    """Read the words of one phrase, using earlier sound for context."""

    def __init__(self, directory, languages):
        from mlx.utils import tree_flatten
        from tokenizers import Tokenizer

        directory = Path(directory)
        config = json.loads((directory / "config.json").read_text())
        weights = mx.load(str(directory / "model.safetensors"))
        self.model = Model(config)
        nn.quantize(self.model, **{k: config["quantization"][k] for k in ("group_size", "bits")},
                    class_predicate=lambda path, _: path + ".scales" in weights)
        wanted = {k for k, _ in tree_flatten(self.model.parameters())}
        self.model.load_weights([(k, v) for k, v in weights.items() if k in wanted])
        self.model.eval()
        mx.eval(self.model.parameters())
        self.filters = filterbank()
        self.tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
        self.end = config["eos_token_id"]
        self.prompt = [config["decoder_start_token_id"],
                       *self.tokenizer.encode(PROMPT, add_special_tokens=False).ids]
        self.languages = {language: self.tokenizer.token_to_id(f"<|{language}|>") for language in languages}
        special = {t["content"] for t in json.loads(self.tokenizer.to_str())["added_tokens"] if t["special"]}
        self.labels = {"<unk>": 0}
        for i in range(self.tokenizer.get_vocab_size()):
            piece = self.tokenizer.id_to_token(i)
            if piece not in special and (label := self._label(piece)):
                self.labels.setdefault(label, len(self.labels))
        if config["alignment_head_config"]["vocab_size"] != len(self.labels) + 1:
            raise ValueError("Cohere's tokenizer and timing head do not match")

    @staticmethod
    def _label(piece):
        if re.fullmatch(r"<0x[0-9A-Fa-f]{2}>", piece):
            return piece
        start = "▁" if piece.startswith("▁") else ""
        body = plain(piece[len(start):])
        return start + body if body else ""

    def __call__(self, samples, before=None, language=None, prior=None, left=0.):
        """The language and the words. Name a language, or let the model choose.

        A prior maps languages to earlier evidence, in nats. The sound before the phrase only gives context,
        except for its last seconds if some words there were left for this phrase."""
        lead = 0 if before is None else len(before)
        audio = np.concatenate((before, samples)) if lead else samples
        features = mx.array(log_mel(audio, self.filters), dtype=mx.bfloat16)[None]
        encoder, decoder = self.model.model["encoder"], self.model.model["decoder"]
        encoded, state = encoder(features, self.model.timed)
        memory = decoder.proj(encoded)
        cache = [{} for _ in decoder.layers]
        slot = decoder(mx.array([self.prompt]), memory, cache)[0, -1]
        self.evidence = self._evidence(slot)
        if language is None:
            language = max(self.languages, key=lambda k: self.evidence[k] + (prior or {}).get(k, 0))
        token = mx.argmax(decoder(mx.array([[self.languages[language]]]), memory, cache)[:, -1], axis=-1)
        tokens = []
        # Speech has at most about ten tokens a second. More means a loop.
        for _ in range(16 + 14 * len(audio) // RATE):
            following = mx.argmax(decoder(token[None], memory, cache)[:, -1], axis=-1)
            mx.async_eval(following)
            if (value := token.item()) == self.end:
                break
            tokens.append(value)
            token = following
        else:
            tokens = []
        return language, self._words(tokens, state, lead / RATE, left)

    def _evidence(self, logits):
        """The log probability of every language."""
        z = np.array(logits.astype(mx.float32))[list(self.languages.values())]
        return dict(zip(self.languages, z - z.max() - np.log(np.exp(z - z.max()).sum())))

    def _words(self, tokens, state, second, left):
        """The words from this second on, or from a moment before it, with times counted from there."""
        pieces = [self.tokenizer.id_to_token(t) for t in tokens]
        timed = [(i, self.labels[label]) for i, piece in enumerate(pieces)
                 if (label := self._label(piece)) in self.labels]
        if not timed:
            return []
        logits = self.model.word_timestamp_head[self.model.timed](state.astype(mx.float32))[0]
        spans = ctc_spans(np.array(logits), [label for _, label in timed], len(self.labels))
        if spans is None:
            return []
        spans = {i: span for (i, _), span in zip(timed, spans)}
        words = []
        for i, (token, piece) in enumerate(zip(tokens, pieces)):
            # Chinese and Japanese have no spaces. There, every token with a character starts a word.
            if not words or piece.startswith("▁") or i in spans and re.search(r"[぀-ヿ㐀-鿿]", piece):
                words.append(([], []))
            words[-1][0].append(token)
            if i in spans:
                words[-1][1].append(spans[i])
        # Punctuation of its own goes with the word before it. Before the first word it belongs to earlier sound.
        merged = []
        for ids, times in words:
            if times:
                merged.append((list(ids), times[0][0] * STEP - second, times[-1][1] * STEP - second))
            elif merged:
                merged[-1][0].extend(ids)
        found = [Word(" " * self.tokenizer.id_to_token(ids[0]).startswith("▁") + self.tokenizer.decode(ids).strip(), start, end)
                 for ids, start, end in merged]
        return [word for word in found if word.middle >= -(left or .05)]
