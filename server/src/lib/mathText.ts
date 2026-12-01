// Turns the LaTeX the AI writes inside $...$ (e.g. "$\frac{1}{2}$", "$\cos\theta$", "$a_n = a + (n-1)d$") into plain
// readable text for PDFs and emails, which can't draw LaTeX: "1/2", "cos θ", "aₙ = a + (n−1)d".
const SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", theta: "θ", lambda: "λ", mu: "μ", pi: "π", rho: "ρ",
  sigma: "σ", tau: "τ", phi: "φ", varphi: "φ", omega: "ω", Delta: "Δ", Sigma: "Σ", Omega: "Ω", Theta: "Θ", Pi: "Π", Phi: "Φ", Lambda: "Λ",
  times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓", le: "≤", leq: "≤", ge: "≥", geq: "≥", neq: "≠", ne: "≠", approx: "≈", equiv: "≡",
  infty: "∞", circ: "°", degree: "°", to: "→", rightarrow: "→", Rightarrow: "⇒", implies: "⇒", leftarrow: "←", therefore: "∴", because: "∵",
  angle: "∠", triangle: "△", perp: "⊥", parallel: "∥", propto: "∝", partial: "∂", nabla: "∇", int: "∫", sum: "Σ", prod: "Π",
  in: "∈", notin: "∉", subset: "⊂", cup: "∪", cap: "∩", forall: "∀", exists: "∃", ldots: "…", cdots: "⋯", dots: "…", quad: " ", qquad: "  ",
};
const FUNCS = ["sin", "cos", "tan", "cot", "sec", "csc", "cosec", "log", "ln", "lim", "max", "min", "exp", "sinh", "cosh", "tanh"];
const SUP: Record<string, string> = { "−": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻", "n": "ⁿ", "i": "ⁱ", "(": "⁽", ")": "⁾" };
const SUB: Record<string, string> = { "−": "₋", "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋", "n": "ₙ", "i": "ᵢ", "a": "ₐ", "e": "ₑ", "o": "ₒ", "x": "ₓ", "k": "ₖ", "m": "ₘ", "r": "ᵣ", "t": "ₜ", "(": "₍", ")": "₎" };

/** The {...} group starting at s[i] (which must be "{"): its content and the index after it. */
function group(s: string, i: number): [string, number] {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}" && --depth === 0) return [s.slice(i + 1, j), j + 1];
  }
  return [s.slice(i + 1), s.length];
}
const script = (body: string, map: Record<string, string>, mark: string) =>
  [...body].every((c) => map[c]) ? [...body].map((c) => map[c]).join("") : `${mark}${body.length > 1 ? `(${body})` : body}`;

function convert(m: string): string {
  let out = "", i = 0;
  while (i < m.length) {
    const c = m[i];
    if (c === "\\") {
      const name = /^[A-Za-z]+/.exec(m.slice(i + 1))?.[0] ?? "";
      if (!name) { out += m[i + 1] === "\\" ? " " : m[i + 1] ?? ""; i += 2; continue; } // \\, \{ \% \,
      i += 1 + name.length;
      if (name === "frac" || name === "dfrac" || name === "tfrac") {
        const [a, i1] = m[i] === "{" ? group(m, i) : [m[i] ?? "", i + 1];
        const [b, i2] = m[i1] === "{" ? group(m, i1) : [m[i1] ?? "", i1 + 1];
        const wrap = (x: string) => (/^[\w.]+$/.test(x) ? x : `(${x})`);
        const f = `${wrap(convert(a))}/${wrap(convert(b))}`;
        out += /^[A-Za-z(\\]/.test(m[i2] ?? "") ? `(${f})` : f; i = i2; // (1/2)mv², not 1/2mv²
      } else if (name === "sqrt") {
        const [a, i1] = m[i] === "{" ? group(m, i) : [m[i] ?? "", i + 1];
        const inner = convert(a);
        out += /^[\w.]+$/.test(inner) ? `√${inner}` : `√(${inner})`; i = i1;
      } else if (["text", "mathrm", "mathbf", "mathit", "textbf", "operatorname", "mbox", "boldsymbol"].includes(name)) {
        if (m[i] === "{") { const [a, i1] = group(m, i); out += convert(a); i = i1; }
      } else if (name === "left" || name === "right" || name === "displaystyle" || name === "limits") { /* drop */ }
      else if (FUNCS.includes(name)) out += name + (/^[A-Za-z0-9\\]/.test(m[i] ?? "") ? " " : "");
      else if (SYMBOLS[name] !== undefined) out += SYMBOLS[name] + (/^[A-Za-z]/.test(m[i] ?? "") ? " " : "");
      else out += name;
    } else if (c === "^" || c === "_") {
      // ^{...}, ^\command (e.g. ^\circ) or a single character
      const cmd = m[i + 1] === "\\" ? /^\\[A-Za-z]+/.exec(m.slice(i + 1))?.[0] : undefined;
      const [body, i1] = m[i + 1] === "{" ? group(m, i + 1) : cmd ? [cmd, i + 1 + cmd.length] : [m[i + 1] ?? "", i + 2];
      const b = convert(body);
      out += c === "^" ? (b === "∘" || b === "°" || b === "circ" ? "°" : script(b, SUP, "^")) : script(b, SUB, "_");
      i = i1;
    } else if (c === "{" || c === "}") i++;
    else if (c === "-") { out += "−"; i++; }
    else { out += c; i++; }
  }
  return out.replace(/ {2,}/g, " ");
}

/** Plain text with every $...$ (or $$...$$) part converted; text outside the math is left as it is. */
export function mathToText(s: string): string {
  if (!s || !s.includes("$") && !s.includes("\\")) return s;
  const withMath = s.replace(/\$\$([^$]+)\$\$|\$([^$]+)\$/g, (_, a, b) => convert((a ?? b).trim()));
  // Stray LaTeX commands outside $...$ (the AI sometimes forgets the dollars).
  return /\\[A-Za-z]/.test(withMath) ? withMath.replace(/\\[A-Za-z]+(\{[^}]*\})*/g, (t) => convert(t)) : withMath;
}
