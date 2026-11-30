// The portal is served over plain http (192.168.x.x), which is not a secure
// context, so `navigator.clipboard` is undefined in Chrome and every
// `navigator.clipboard.writeText(...)` call throws before it copies anything.
// Fall back to the old selection + execCommand('copy') trick, which still works
// on insecure origins as long as it runs inside the click handler.
export async function copyText(text) {
  const s = String(text ?? '');
  if (!s) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(s);
      return true;
    }
  } catch {
    // permission denied / not allowed - fall through to the legacy path
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = s;
    // Keep it off-screen but still focusable, or the selection is dropped.
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, s.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
