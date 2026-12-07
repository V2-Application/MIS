"""Turn the model's streamed text into speakable pieces.

speakable(): what a voice must not read out - markdown marks, table pipes, URLs, emoji - goes; % and the
rupee sign become words. The model is told not to write them (voice_llm.VOICE_STYLE); this is the net.

SentenceChunker: text deltas in, whole sentences out, as soon as each one is complete, so speech starts
while the model is still writing. The first piece may be cut at a comma once it is long enough (the
caller hears something sooner); a run-on sentence is cut at a comma or space past SOFT_MAX characters.
A full stop between digits ("12.4") is not a sentence end.
"""
import re

_URL = re.compile(r"https?://\S+|www\.\S+", re.I)
_EMOJI = re.compile("[\U0001F000-\U0001FAFF☀-➿️]")
_MD = re.compile(r"[*_`#>|~]+")
_SENT_END = re.compile(r"(?<!\d)[.!?।](?=\s)|(?<=\d)[.!?।](?=\s+[^\d\s])|\n+")


def speakable(text: str) -> str:
    t = _URL.sub("", text or "")
    t = _EMOJI.sub("", t)
    t = t.replace("₹", " rupees ").replace("Rs.", "rupees").replace("%", " percent")
    t = re.sub(r"^\s*[-•]\s+", "", t, flags=re.M)   # bullet marks
    t = _MD.sub("", t)
    t = re.sub(r"[ \t]{2,}", " ", t)
    return t


class SentenceChunker:
    FIRST_MIN = 28    # the first piece may end at a comma after this many characters
    SOFT_MAX = 180

    def __init__(self) -> None:
        self.buf = ""
        self.first = True

    def feed(self, delta: str) -> list[str]:
        self.buf += delta
        out = []
        while True:
            cut = self._cut()
            if cut is None:
                break
            piece = self.buf[:cut].strip()
            self.buf = self.buf[cut:]
            if piece:
                out.append(piece)
                self.first = False
        return out

    def flush(self) -> str:
        piece, self.buf = self.buf.strip(), ""
        return piece

    def _cut(self):
        b = self.buf
        m = _SENT_END.search(b)
        if m:
            return m.end()
        if self.first and len(b) >= self.FIRST_MIN:
            c = max(b.rfind(", "), b.rfind("; "), b.rfind(": "))
            if c >= self.FIRST_MIN - 10:
                return c + 1
        if len(b) > self.SOFT_MAX:
            c = max(b.rfind(", ", 0, self.SOFT_MAX), b.rfind("; ", 0, self.SOFT_MAX))
            if c < 40:
                c = b.rfind(" ", 0, self.SOFT_MAX)
            return c + 1 if c > 0 else self.SOFT_MAX
        return None
