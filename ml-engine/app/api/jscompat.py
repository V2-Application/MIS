"""JavaScript value semantics for the ported Ask assistant (ceo_chat.py, mis_ask_sql.py).

The Node code it replaces leans on JS rules everywhere - String(v), Number(v), truthiness, `||`,
`a > b` across types, JSON.stringify (undefined dropped, integer-like keys first, numbers printed
JS style), toPrecision / toFixed rounding (ties away from zero), UTF-16 string lengths and slices,
and regex classes (\\s is Unicode whitespace, \\b and /i are ASCII). These helpers reproduce them
so the Python port answers byte for byte what Node answered.

UNDEF stands for `undefined` (a missing key); None is `null`.
"""
import json
import math
import re
from decimal import ROUND_HALF_UP, Decimal


class _Undef:
    __slots__ = ()

    def __bool__(self):
        return False

    def __repr__(self):
        return "undefined"


UNDEF = _Undef()

# ── strings ──────────────────────────────────────────────────────────────────
# JS WhiteSpace + LineTerminator: what \s matches and what trim() strips.
WS_CHARS = ("\t\n\x0b\x0c\r            "
            "      　﻿")
S = "[\t\n\x0b\x0c\r    -     　﻿]"
NS = "[^\t\n\x0b\x0c\r    -     　﻿]"
_WS_RUN = re.compile(S + "+")
_LONE = re.compile("[\ud800-\udfff]")


def trim(s: str) -> str:
    return s.strip(WS_CHARS)


def collapse_ws(s: str) -> str:
    """s.replace(/\\s+/g, ' ')"""
    return _WS_RUN.sub(" ", s)


def u16(s: str) -> str:
    """The string as JS sees it: one char per UTF-16 code unit (astral chars become two surrogates)."""
    if all(ord(c) < 0x10000 for c in s):
        return s
    b = s.encode("utf-16-le", "surrogatepass")
    return "".join(chr(int.from_bytes(b[i:i + 2], "little")) for i in range(0, len(b), 2))


def from_u16(s: str) -> str:
    """Back from u16(): surrogate pairs become one char again; a lone surrogate stays as it is."""
    if not any("\ud800" <= c <= "\udfff" for c in s):
        return s
    out, i, n = [], 0, len(s)
    while i < n:
        c = s[i]
        if "\ud800" <= c <= "\udbff" and i + 1 < n and "\udc00" <= s[i + 1] <= "\udfff":
            out.append(chr(0x10000 + ((ord(c) - 0xD800) << 10) + (ord(s[i + 1]) - 0xDC00)))
            i += 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def length(s: str) -> int:
    """s.length (UTF-16 code units)."""
    return len(u16(s))


def slice_(s: str, a: int, b: int | None = None) -> str:
    """s.slice(a, b) in UTF-16 code units."""
    t = u16(s)
    return from_u16(t[a:b] if b is not None else t[a:])


def upper(s: str) -> str:
    return s.upper()


# ── numbers ──────────────────────────────────────────────────────────────────
def is_num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def num_str(x) -> str:
    """Number.prototype.toString()."""
    if isinstance(x, int):
        if abs(x) <= 2 ** 53:
            return str(x)
        x = float(x)
    if x != x:
        return "NaN"
    if math.isinf(x):
        return "Infinity" if x > 0 else "-Infinity"
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    r = repr(abs(x))
    mant, _, exp = r.partition("e")
    exp = int(exp) if exp else 0
    ip, _, fp = mant.partition(".")
    digits = ip + fp
    n = len(ip) + exp
    while digits.startswith("0"):
        digits = digits[1:]
        n -= 1
    digits = digits.rstrip("0") or "0"
    k = len(digits)
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        out = digits[0] + ("." + digits[1:] if k > 1 else "") + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + out


_DEC_LIT = re.compile(r"[+-]?(?:(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)\Z")


def to_number(v):
    """Number(v) / ToNumber. NaN is float('nan')."""
    if v is None:
        return 0
    if v is UNDEF:
        return float("nan")
    if isinstance(v, bool):
        return 1 if v else 0
    if isinstance(v, (int, float)):
        return v
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, str):
        s = trim(v)
        if s == "":
            return 0
        low = s[:2].lower()
        try:
            if low == "0x":
                return int(s[2:], 16) if re.fullmatch(r"[0-9a-fA-F]+", s[2:]) else float("nan")
            if low == "0o":
                return int(s[2:], 8) if re.fullmatch(r"[0-7]+", s[2:]) else float("nan")
            if low == "0b":
                return int(s[2:], 2) if re.fullmatch(r"[01]+", s[2:]) else float("nan")
        except ValueError:
            return float("nan")
        if s in ("Infinity", "+Infinity"):
            return float("inf")
        if s == "-Infinity":
            return float("-inf")
        if _DEC_LIT.match(s):
            f = float(s)
            return int(f) if f.is_integer() and abs(f) <= 2 ** 53 and "." not in s and "e" not in s.lower() else f
        return float("nan")
    if isinstance(v, list):
        if not v:
            return 0
        if len(v) == 1:
            return to_number(js_str(v[0]) if v[0] is not None else "")
        return float("nan")
    return float("nan")


def nan(v) -> bool:
    return isinstance(v, float) and v != v


def to_precision(x, p: int):
    """Number(x.toPrecision(p)) - rounded on the exact binary value, ties away from zero."""
    if not is_num(x) or (isinstance(x, float) and not math.isfinite(x)):
        return x
    if x == 0:
        return 0
    d = Decimal(x)
    neg = d < 0
    d = abs(d)
    e = d.adjusted()
    q = d.scaleb(-(e - p + 1)).quantize(Decimal(1), rounding=ROUND_HALF_UP)
    v = float(q.scaleb(e - p + 1))
    return -v if neg else v


def to_fixed(x, f: int):
    """Number(x.toFixed(f))."""
    if isinstance(x, float) and not math.isfinite(x):
        return x
    if abs(x) >= 1e21:
        return x
    d = Decimal(x).quantize(Decimal(1).scaleb(-f), rounding=ROUND_HALF_UP)
    return float(d)


# ── values ───────────────────────────────────────────────────────────────────
def truthy(v) -> bool:
    if v is None or v is UNDEF or v is False:
        return False
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v == v and v != 0
    if isinstance(v, str):
        return v != ""
    return True


def or_(*vals):
    """a || b || c"""
    for v in vals[:-1]:
        if truthy(v):
            return v
    return vals[-1]


def nn(a, b):
    """a ?? b"""
    return b if a is None or a is UNDEF else a


def get(o, k):
    """o[k] / o?.[k]: UNDEF when missing (or o is not an object)."""
    if isinstance(o, dict):
        return o.get(k, UNDEF) if k in o else UNDEF
    if isinstance(o, list) and isinstance(k, int) and not isinstance(k, bool):
        return o[k] if 0 <= k < len(o) else UNDEF
    if isinstance(o, str) and k == "length":
        return length(o)
    return UNDEF


def js_str(v) -> str:
    """String(v) / template-literal interpolation."""
    if v is None:
        return "null"
    if v is UNDEF:
        return "undefined"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return num_str(v)
    if isinstance(v, Decimal):
        return num_str(float(v))
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        return ",".join("" if x is None or x is UNDEF else js_str(x) for x in v)
    if isinstance(v, dict):
        return "[object Object]"
    return str(v)


def _prim(v):
    if v is None or v is UNDEF or isinstance(v, (bool, int, float, str)):
        return v
    return js_str(v)


def gt(a, b) -> bool:
    """a > b"""
    a, b = _prim(a), _prim(b)
    if isinstance(a, str) and isinstance(b, str):
        return u16(a) > u16(b)
    x, y = to_number(a), to_number(b)
    return not (nan(x) or nan(y)) and x > y


def lt(a, b) -> bool:
    return gt(b, a)


def sub(a, b):
    """a - b"""
    x, y = to_number(_prim(a)), to_number(_prim(b))
    if nan(x) or nan(y):
        return float("nan")
    return x - y


# ── JSON ─────────────────────────────────────────────────────────────────────
def _parse_int(s):
    i = int(s)
    return i if abs(i) <= 2 ** 53 else float(s)


def _no_const(name):
    raise ValueError(f"Unexpected token {name}")


def loads(text: str):
    """JSON.parse: no NaN / Infinity; integers past 2^53 lose precision as in JS."""
    return json.loads(text, parse_int=_parse_int, parse_constant=_no_const)


def _index_key(k: str) -> bool:
    return k.isdigit() and k.isascii() and (k == "0" or not k.startswith("0")) and int(k) < 4294967295


def _s(s: str) -> str:
    out = json.dumps(s, ensure_ascii=False)
    return _LONE.sub(lambda m: "\\u%04x" % ord(m.group()), out) if _LONE.search(out) else out


def dumps(v) -> str:
    """JSON.stringify(v)."""
    parts: list = []
    _enc(v, parts)
    return "".join(parts)


def _enc(v, out):
    if v is None or v is UNDEF:
        out.append("null")
    elif v is True:
        out.append("true")
    elif v is False:
        out.append("false")
    elif isinstance(v, (int, float)):
        out.append("null" if isinstance(v, float) and not math.isfinite(v) else num_str(v))
    elif isinstance(v, Decimal):
        f = float(v)
        out.append(num_str(f) if math.isfinite(f) else "null")
    elif isinstance(v, str):
        out.append(_s(v))
    elif isinstance(v, (list, tuple)):
        out.append("[")
        for i, x in enumerate(v):
            if i:
                out.append(",")
            if callable(x) and not isinstance(x, type):
                out.append("null")
            else:
                _enc(x, out)
        out.append("]")
    elif isinstance(v, dict):
        keys = [str(k) for k in v.keys()]
        idx = sorted((k for k in keys if _index_key(k)), key=int)
        rest = [k for k in keys if not _index_key(k)]
        lookup = {str(k): x for k, x in v.items()}
        out.append("{")
        first = True
        for k in idx + rest:
            x = lookup[k]
            if x is UNDEF or callable(x):
                continue
            if not first:
                out.append(",")
            first = False
            out.append(_s(k))
            out.append(":")
            _enc(x, out)
        out.append("}")
    elif hasattr(v, "to_json_value"):
        _enc(v.to_json_value(), out)
    else:
        out.append(_s(str(v)))


def strip_undef(v):
    """A copy without UNDEF members (what JSON.parse(JSON.stringify(v)) keeps)."""
    if isinstance(v, dict):
        return {k: strip_undef(x) for k, x in v.items() if x is not UNDEF}
    if isinstance(v, list):
        return [None if x is UNDEF else strip_undef(x) for x in v]
    return v
