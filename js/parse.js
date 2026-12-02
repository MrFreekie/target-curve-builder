// Reading numbers typed into text boxes, and binding a box to a number in the document.

/** Parse "12", "-3.5" or "3,5". Rejects "1,000", "1e3", "0x10" and empty text (returns NaN). */
export function parseNum(s) {
  const t = String(s).trim();
  if (!/^[-+]?(\d+([.,]\d*)?|[.,]\d+)$/.test(t)) return NaN;
  if (/^[-+]?\d{1,3},\d{3}$/.test(t)) return NaN; // "1,000" is ambiguous: thousands or decimal?
  return Number(t.replace(",", "."));
}

let msgUid = 0;

/**
 * Mark a number box as refused, with the reason shown just below it (linked by aria-describedby), or clear that when
 * `message` is null.
 * @param {HTMLInputElement} input
 * @param {string|null} message
 */
export function setProblem(input, message) {
  let el = input.dataset.msg ? document.getElementById(input.dataset.msg) : null;
  if (!message) {
    input.removeAttribute("aria-invalid");
    if (el) el.hidden = true;
    return;
  }
  input.setAttribute("aria-invalid", "true");
  if (!el) {
    el = document.createElement("p");
    el.className = "field-msg";
    el.id = `field-msg-${++msgUid}`;
    input.dataset.msg = el.id;
    input.setAttribute("aria-describedby", [input.getAttribute("aria-describedby"), el.id].filter(Boolean).join(" "));
    (input.closest(".field") ?? input.parentElement).append(el);
  }
  el.textContent = message;
  el.hidden = false;
}

/** The reason typed text can't be used as a number, or what `check` says is wrong with the number, or null. */
export function numberProblem(n, check) {
  if (!Number.isFinite(n)) return "Type a number.";
  return check ? check(n) || null : null;
}

/**
 * Make the binder for number boxes. The returned function ties a box to a number in the document.
 * @param {{$: (id: string) => HTMLElement, update: () => void}} app
 */
export function createBindNum({ $, update }) {
  /**
   * A text box bound to a number in the document. `get` gives the value the document holds now, so a box that was
   * typed into badly goes back to what the document really has, even after a preset, undo or shared link changed it.
   * `check(n)` returns why a number can't be kept (a sentence), or null; a refused value is never stored.
   */
  return (id, set, get, { optional = false, check = null } = {}) => {
    $(id).addEventListener("blur", () => {
      if ($(id).getAttribute("aria-invalid")) { $(id).value = String(get() ?? ""); setProblem($(id), null); }
    });
    $(id).addEventListener("input", () => {
      const raw = $(id).value.trim();
      const problem = raw === "" && optional ? null : numberProblem(parseNum(raw), check);
      setProblem($(id), problem);
      if (problem) return;
      set(raw === "" && optional ? null : parseNum(raw));
      update();
    });
  };
}
